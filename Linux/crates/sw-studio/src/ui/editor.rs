//! The editor: the files of one widget, the code editor of gpui-kit with
//! completion from the shared API metadata, and the live preview.

use std::collections::BTreeMap;
use std::rc::Rc;
use std::sync::Arc;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{CompletionProvider, Editor, EditorState, InputEvent, Rope};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::{ActiveTheme as _, StyledExt as _, IconName, Selectable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{App, AppContext as _, Context, Entity, Focusable as _, InteractiveElement as _, IntoElement, ParentElement as _, Result, SharedString, Styled as _, Subscription, Task, Window, div, px};
use lsp_types::{CompletionContext, CompletionItem, CompletionItemKind, CompletionResponse, CompletionTextEdit, Documentation, Position, Range, TextEdit};

use super::preview_pane::PreviewPane;
use super::window::{Page, StudioWindow};
use crate::completion::{ApiReference, Kind};
use crate::strings::{t, tf};

pub(super) struct EditorSession {
    /// The folder name of the widget.
    pub name: String,
    installation: String,
    saved_text: Option<String>,
    // Other dirty files retain both their original revision and local text.
    drafts: BTreeMap<String, (String, String)>,
    files: Vec<String>,
    /// The file that is open.
    pub path: String,
    /// `None` for a file that is not text.
    editor: Option<Entity<EditorState>>,
    pub dirty: bool,
    /// The outcome of the last save, shown beside the file name.
    status: Option<(bool, String)>,
    pub pane: PreviewPane,
    /// The AI conversation about this widget, when it is open beside the code.
    pub ai: Option<super::ai::AiView>,
    /// What is granted to and picked for this widget, while "Data access" is shown in place of the code.
    pub access: Option<crate::access::AccessState>,
    _changes: Option<Subscription>,
}

impl EditorSession {
    pub fn has_unsaved(&self) -> bool { self.dirty || !self.drafts.is_empty() }

    pub fn unsaved_paths(&self) -> Option<String> {
        let mut paths: Vec<_> = self.drafts.keys().cloned().collect();
        if self.dirty { paths.push(self.path.clone()); }
        paths.sort();
        if paths.is_empty() { None } else { Some(paths.join(", ")) }
    }

    /// Overlay all dirty files, including the current editor, without saving.
    pub fn unsaved(&self, cx: &App) -> Vec<(String, String)> {
        let mut edits: Vec<_> = self.drafts.iter().map(|(path, (_, text))| (path.clone(), text.clone())).collect();
        if let Some(editor) = self.editor.as_ref().filter(|_| self.dirty) {
            edits.push((self.path.clone(), editor.read(cx).value().to_string()));
        }
        edits
    }
}

/// Feeds the editor's completion menu from [`ApiReference`].
struct ApiCompletions(Arc<ApiReference>);

impl CompletionProvider for ApiCompletions {
    fn completions(&self, text: &Rope, offset: usize, _: CompletionContext, _: &mut Window, _: &mut App) -> Task<Result<CompletionResponse>> {
        let text = text.to_string();
        let Some(completions) = self.0.complete(&text, offset) else { return Task::ready(Ok(CompletionResponse::Array(Vec::new()))) };
        // The editor takes positions as line and UTF-16 column.
        let position = |byte: usize| {
            let before = &text[..byte];
            let line_start = before.rfind('\n').map_or(0, |index| index + 1);
            Position::new(before.matches('\n').count() as u32, before[line_start..].encode_utf16().count() as u32)
        };
        let range = Range::new(position(completions.from), position(offset.min(text.len())));
        let items = completions
            .items
            .into_iter()
            .map(|item| CompletionItem {
                label: item.label,
                detail: (!item.detail.is_empty()).then_some(item.detail),
                documentation: (!item.documentation.is_empty()).then_some(Documentation::String(item.documentation)),
                kind: Some(match item.kind {
                    Kind::Component => CompletionItemKind::CLASS,
                    Kind::Property => CompletionItemKind::PROPERTY,
                    Kind::Value => CompletionItemKind::ENUM_MEMBER,
                    Kind::Function => CompletionItemKind::FUNCTION,
                    Kind::Global => CompletionItemKind::VARIABLE,
                }),
                text_edit: Some(CompletionTextEdit::Edit(TextEdit { range, new_text: item.insert })),
                ..Default::default()
            })
            .collect();
        Task::ready(Ok(CompletionResponse::Array(items)))
    }

    fn is_completion_trigger(&self, _: usize, new_text: &str, _: &mut App) -> bool {
        ApiReference::is_trigger(new_text)
    }
}

fn is_script(path: &str) -> bool {
    path.ends_with(".js") || path.ends_with(".jsx") || path.ends_with(".mjs")
}

impl StudioWindow {
    /// Opens a widget in the editor at `path`, or at its entry.
    pub(super) fn open_editor(&mut self, name: &str, path: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(card), Ok(mut files)) = (self.studio.widget(name).filter(|card| card.readable), self.studio.files(name)) else {
            if !self.editor.as_ref().is_some_and(EditorSession::has_unsaved) {
                self.page = Page::Library;
                self.reload_library(cx);
            }
            return self.notify_error(tf("editor.missing", &[name]), window, cx);
        };
        if self.editor.as_ref().is_some_and(|session| session.has_unsaved() &&
            (session.name != card.name || session.installation != card.installation)) {
            return self.notify_error("Installation changed; preserve or discard the old drafts before reopening.".into(), window, cx);
        }
        // Keep deleted draft paths visible so the user can recover their text.
        // Conditional save rejects a missing original instead of recreating it.
        if let Some(session) = self.editor.as_ref().filter(|session| session.installation == card.installation) {
            for (draft_path, _) in session.unsaved(cx) {
                if !files.contains(&draft_path) { files.push(draft_path); }
            }
        }
        let path = path.filter(|path| files.contains(path)).unwrap_or_else(|| self.studio.entry(&card.name));
        let (pane, ai, mut drafts) = match self.editor.take() {
            Some(mut previous) if previous.name == card.name && previous.installation == card.installation => {
                if previous.dirty {
                    if let (Some(editor), Some(base)) = (&previous.editor, previous.saved_text.take()) {
                        previous.drafts.insert(previous.path.clone(), (base, editor.read(cx).value().to_string()));
                    }
                }
                (previous.pane, previous.ai, previous.drafts)
            },
            previous => {
                if let Some(previous) = previous {
                    if let Some(view) = previous.ai {
                        self.retire_ai(view);
                    }
                    self.retired.extend(previous.pane.shown);
                }
                (PreviewPane::new(card.families.clone(), self.dark(cx)), None, BTreeMap::new())
            }
        };
        let (saved_text, text, dirty) = match drafts.remove(&path) {
            Some((base, text)) => (Some(base), Some(text), true),
            None => {
                let text = self.studio.read_text(&card.name, &path).ok().flatten();
                (text.clone(), text, false)
            }
        };
        let editor = text.map(|text| {
            let api = self.api.clone();
            let script = is_script(&path);
            cx.new(|cx| {
                let mut state = EditorState::new(window, cx).line_number(true).default_value(text);
                if script {
                    state = state.language("javascript");
                    state.lsp_mut().completion_provider = Some(Rc::new(ApiCompletions(api)));
                }
                state
            })
        });
        let changes = editor.as_ref().map(|editor| {
            cx.subscribe(editor, |this, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    this.text_changed(cx);
                }
            })
        });
        if let Some(editor) = &editor {
            let focus = editor.focus_handle(cx);
            window.defer(cx, move |window, cx| focus.focus(window, cx));
        }
        self.editor = Some(EditorSession { name: card.name, installation: card.installation, saved_text, drafts, files, path, editor, dirty, status: None, pane, ai, access: None, _changes: changes });
        self.page = Page::Editor;
        self.request_preview(true, cx);
    }

    fn text_changed(&mut self, cx: &mut Context<Self>) {
        if let Some(session) = &mut self.editor {
            session.dirty = session.editor.as_ref().is_some_and(|editor|
                session.saved_text.as_deref() != Some(editor.read(cx).value().to_string().as_str()));
            session.status = None;
        }
        self.request_preview(false, cx);
    }

    /// Saves the open file through the package store.
    pub(super) fn save(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = self.editor.as_mut().filter(|_| self.page == Page::Editor) else { return };
        let Some(editor) = &session.editor else { return };
        let text = editor.read(cx).value().to_string();
        let Some(expected) = session.saved_text.as_deref() else { return };
        match self.studio.save_text_if_current(&session.name, &session.installation, &session.path, expected, &text) {
            Ok(()) => {
                session.saved_text = Some(text);
                session.dirty = false;
                session.status = Some((true, t("editor.saved")));
                let name = session.name.clone();
                self.forget_thumbnail(&name);
                // The files on disk now are what the preview shows; run it once more from them.
                self.request_preview(true, cx);
            }
            Err(error) => session.status = Some((false, tf("editor.saveFailed", &[&error.0]))),
        }
        cx.notify();
    }

    /// Asks for the name of a new file of the open widget.
    fn new_file(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.editor.is_none() {
            return;
        }
        let input = cx.new(|cx| gpui_kit::component::input::InputState::new(window, cx).placeholder(t("editor.newFile.hint")));
        self.ask_text(t("editor.newFile.title"), input, window, cx, |this, name, window, cx| this.create_file(name, window, cx));
    }

    /// Creates the file through the package layer, which decides whether the name is a path inside the package, and opens it.
    fn create_file(&mut self, typed: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = &mut self.editor else { return };
        let name = session.name.clone();
        if !self.studio.widget(&name).is_some_and(|card| card.installation == session.installation) {
            return self.notify_error("Installation changed; reopen the editor.".into(), window, cx);
        }
        match self.studio.new_file(&name, &typed) {
            Ok(path) => {
                // Listed at once, also when the open file has changes and the user stays in it.
                if let Ok(files) = self.studio.files(&name) {
                    session.files = files;
                }
                self.forget_thumbnail(&name);
                cx.notify();
                self.open_file(path, window, cx);
            }
            Err(error) => self.notify_error(tf("editor.newFile.failed", &[&error.0]), window, cx),
        }
    }

    fn open_file(&mut self, path: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = &mut self.editor else { return };
        if session.path == path {
            // Its code, when "Data access" was shown in its place.
            if session.access.take().is_some() {
                cx.notify();
            }
            return;
        }
        let name = session.name.clone();
        self.open_editor(&name, Some(path), window, cx);
    }

    fn toggle_interface(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = &self.editor else { return; };
        let name = session.name.clone();
        let Some(card) = self.studio.widget(&name).filter(|card| card.installation == session.installation) else {
            return self.notify_error("Installation changed; reopen the editor.".into(), window, cx);
        };
        if session.dirty {
            self.save(window, cx);
            if self.editor.as_ref().is_none_or(|session| session.dirty) { return; }
        }
        if self.editor.as_ref().is_some_and(EditorSession::has_unsaved) {
            return self.notify_error("Save the remaining draft files before changing or opening the installed interface.".into(), window, cx);
        }
        match self.studio.toggle_interface(&name, &card.installation) {
            Ok(enabled) => {
                self.forget_thumbnail(&name);
                self.open_editor(&name, Some(if enabled { "app.jsx".into() } else { "widget.json".into() }), window, cx);
            }
            Err(error) => self.notify_error(error.0, window, cx),
        }
    }

    fn preview_interface(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = &self.editor else { return; };
        let Some(card) = self.studio.widget(&session.name).filter(|card| card.installation == session.installation) else {
            return self.notify_error("Installation changed; reopen the editor.".into(), window, cx);
        };
        let draft = session.unsaved(cx);
        if let Err(error) = super::interface::open_preview(self.studio.clone(), card.installation, draft, cx) {
            self.notify_error(error, window, cx);
        }
    }

    fn open_saved_interface(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = &self.editor else { return };
        let name = session.name.clone();
        let installation = session.installation.clone();
        if session.dirty {
            self.save(window, cx);
            if self.editor.as_ref().is_none_or(|session| session.dirty) { return; }
        }
        if self.editor.as_ref().is_some_and(EditorSession::has_unsaved) {
            return self.notify_error("Save the remaining draft files before changing or opening the installed interface.".into(), window, cx);
        }
        let Some(card) = self.studio.widget(&name).filter(|card| card.has_interface && card.installation == installation) else {
            return self.notify_error("Enable app.jsx in widget.json first.".into(), window, cx);
        };
        if let Err(error) = super::interface::open(self.studio.clone(), card.installation, cx) {
            self.notify_error(error, window, cx);
        }
    }

    pub(super) fn render_editor(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(session) = &self.editor else { return div().into_any_element() };
        let theme = cx.theme();
        let (muted, border, danger, success) = (theme.muted_foreground, theme.border, theme.danger, theme.success);
        let name = session.name.clone();
        let family = session.pane.family.clone();
        let status = match (&session.status, session.dirty) {
            (Some((false, message)), _) => div().text_color(danger).child(message.clone()),
            (_, true) => div().text_color(muted).child(t("editor.unsaved")),
            (Some((true, message)), false) => div().text_color(success).child(message.clone()),
            (None, false) => div(),
        };
        let header = h_flex()
            .p_3()
            .gap_2()
            .border_b_1()
            .border_color(border)
            .child(Button::new("editor-back").icon(IconName::ArrowLeft).ghost().tooltip(t("action.back")).accessibility_label(t("action.back")).on_click(cx.listener(|this, _, window, cx| this.back(window, cx))))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .child(div().font_semibold().truncate().child(SharedString::from(session.name.clone())))
                    .child(h_flex().gap_2().text_sm().child(div().text_color(muted).truncate().child(SharedString::from(session.path.clone()))).child(status)),
            )
            .child(Button::new("editor-ai").label(t("ai.open")).map(|button| if session.ai.is_some() { button.primary() } else { button.outline() }).selected(session.ai.is_some()).on_click(cx.listener(|this, _, window, cx| this.toggle_ai(window, cx))))
            .child(Button::new("editor-access").label(t("access.open")).map(|button| if session.access.is_some() { button.primary() } else { button.outline() }).selected(session.access.is_some()).on_click(cx.listener(|this, _, _, cx| this.toggle_access(cx))))
            .child(Button::new("editor-export").label(t("action.export")).outline().on_click(cx.listener({
                let name = name.clone();
                move |this, _, window, cx| this.export(name.clone(), window, cx)
            })))
            .child(Button::new("editor-add").label(t("action.addToDesktop")).outline().on_click(cx.listener(move |this, _, window, cx| this.add_to_desktop(name.clone(), Some(family.clone()), window, cx))))
            .child(Button::new("editor-interface-toggle").label("Enable / disable app.jsx").outline().tooltip("Retain existing app.jsx source").on_click(cx.listener(|this, _, window, cx| this.toggle_interface(window, cx))))
            .child(Button::new("editor-interface-preview").label("Preview draft").outline().tooltip("Isolated native preview without saving").on_click(cx.listener(|this, _, window, cx| this.preview_interface(window, cx))))
            .child(Button::new("editor-interface").label("Open Interface").outline().tooltip("Save and open native interface").on_click(cx.listener(|this, _, window, cx| this.open_saved_interface(window, cx))))
            .child(Button::new("editor-save").label(t("action.save")).primary().tooltip(t("editor.saveHint")).on_click(cx.listener(|this, _, window, cx| this.save(window, cx))));

        let files = v_flex().w(px(190.)).h_full().flex_shrink_0().border_r_1().border_color(border).child(
            h_flex()
                .pl_3()
                .pr_1()
                .py_1()
                .child(div().flex_1().text_sm().font_semibold().text_color(muted).child(t("editor.files")))
                .child(Button::new("editor-new-file").icon(IconName::Plus).ghost().small().tooltip(t("editor.newFile")).accessibility_label(t("editor.newFile")).on_click(cx.listener(|this, _, window, cx| this.new_file(window, cx)))),
        ).child(
            div().id("editor-files").flex_1().min_h_0().overflow_y_scrollbar().child(v_flex().px_1().gap_0p5().children(session.files.iter().enumerate().map(|(index, path)| {
                let target = path.clone();
                // File names come from the package: shown as text.
                let dirty = session.drafts.contains_key(path) || (*path == session.path && session.dirty);
                let label = if dirty { format!("• {path}") } else { path.clone() };
                Button::new(("editor-file", index)).child(div().w_full().truncate().child(SharedString::from(label))).small().ghost().w_full().selected(*path == session.path && session.access.is_none()).on_click(cx.listener(move |this, _, window, cx| this.open_file(target.clone(), window, cx)))
            }))),
        );
        let code = match (&session.access, &session.editor) {
            (Some(state), _) => self.render_access(state, cx).into_any_element(),
            (None, Some(editor)) => div().flex_1().min_w_0().h_full().child(Editor::new(editor).bordered(false).aria_label(t("editor.code")).h_full()).into_any_element(),
            (None, None) => div().flex_1().min_w_0().h_full().p_6().text_color(muted).child(t("editor.binary")).into_any_element(),
        };
        v_flex().size_full().child(header).child(h_flex().flex_1().min_h_0().items_start().child(files).child(code).children(session.ai.as_ref().map(|view| self.render_ai(view, session.pane.error.is_some(), cx))).child(self.render_pane(&session.pane, cx))).into_any_element()
    }
}
