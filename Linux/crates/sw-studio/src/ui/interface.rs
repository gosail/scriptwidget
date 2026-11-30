//! Native app.jsx presentation. The GPUI thread never evaluates JavaScript.
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use std::time::Duration;
use futures::StreamExt as _;
use super::interface_lifecycle;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::{ActiveTheme as _, Disableable as _, h_flex, v_flex};
use gpui_kit::{AnyElement, App, AppContext as _, Bounds, Context, Entity, Focusable as _, InteractiveElement as _, IntoElement, ParentElement as _, Render, SharedString, Styled as _, Subscription, Task, TitlebarOptions, Window, WindowBounds, WindowOptions, div, px, size};
use serde_json::{Value, json};
use sw_core::{InterfaceFrame, InterfaceNode, InterfaceTurn};
use sw_core::json::ObjectExt;
use crate::model::{InterfaceSession, Studio};

/// Open the opted-in application in its own GPUI window. Ordinary Widget
/// previews do not load this view or allocate a persistent realm.
pub(super) fn open(studio: Arc<Studio>, installation: String, cx: &mut App) -> Result<(), String> {
    open_window(studio, installation, None, cx)
}
pub(super) fn open_preview(studio: Arc<Studio>, installation: String, draft: (String, String), cx: &mut App) -> Result<(), String> {
    open_window(studio, installation, Some(draft), cx)
}
fn open_window(studio: Arc<Studio>, installation: String, draft: Option<(String, String)>, cx: &mut App) -> Result<(), String> {
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(Bounds::centered(None, size(px(900.), px(680.)), cx))),
        titlebar: Some(TitlebarOptions { title: Some("ScriptWidget".into()), ..Default::default() }),
        app_id: Some(super::APP_ID.to_owned()),
        ..Default::default()
    };
    gpui_kit::open_window(options, cx, move |window, cx| {
        cx.new(|cx| NativeInterfaceView::new(studio, installation, draft, window, cx))
    }).map(|_| ()).map_err(|error| error.to_string())
}

struct Field {
    state: Entity<InputState>,
    _subscription: Subscription,
    handler: String,
    pending: u64,
}
struct Event {
    id: String,
    kind: String,
    sequence: u64,
    json: Value,
}
struct NativeInterfaceView {
    studio: Arc<Studio>,
    installation: String,
    draft: Option<(String, String)>,
    alive: Arc<AtomicBool>,
    session: Option<InterfaceSession>,
    frame: Option<InterfaceFrame>,
    fields: HashMap<String, Field>,
    waiting: VecDeque<Event>,
    generation: u64,
    sequence: u64,
    completed: u64,
    busy: bool,
    window_active: bool,
    system_blocked: bool,
    paused: bool,
    _activation: Subscription,
    _system_events: Task<()>,
    updating: bool,
    error: Option<String>,
    notice: Option<String>,
}

impl NativeInterfaceView {
    fn new(studio: Arc<Studio>, installation: String, draft: Option<(String, String)>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let activation = cx.observe_window_activation(window, |this, window, cx| {
            this.activation_changed(window.is_window_active(), window, cx);
        });
        let (system_blocked, mut changes) = interface_lifecycle::subscribe();
        let system_events = cx.spawn_in(window, async move |this, cx| {
            while let Some(change) = changes.next().await {
                if this.update_in(cx, |this, window, cx| this.system_changed(change, window, cx)).is_err() { break; }
            }
        });
        let mut view = Self { studio, installation, draft, alive: Arc::new(AtomicBool::new(false)), session: None, frame: None,
            fields: HashMap::new(), waiting: VecDeque::new(), generation: 0, sequence: 0, completed: 0,
            busy: false, window_active: window.is_window_active(), system_blocked, paused: false,
            _activation: activation, _system_events: system_events, updating: false, error: None, notice: None };
        if view.can_run() { view.restart(window, cx); }
        view
    }
    fn stop(&mut self) {
        self.alive.store(false, Ordering::Release);
        if let Some(session) = self.session.take() { session.executor.close(); }
        self.generation = self.generation.wrapping_add(1);
        self.fields.clear(); self.waiting.clear(); self.frame = None; self.busy = false;
        self.sequence = 0; self.completed = 0; self.paused = false;
    }
    fn fail(&mut self, message: String, cx: &mut Context<Self>) {
        self.stop(); self.error = Some(message); cx.notify();
    }
    fn can_run(&self) -> bool { self.window_active && !self.system_blocked }
    fn system_changed(&mut self, change: interface_lifecycle::Change, window: &mut Window, cx: &mut Context<Self>) {
        self.system_blocked = change.blocked;
        // A sleep/lock or clock reset invalidates the lease before this UI
        // callback arrives. No old realm may be resumed after that boundary.
        if change.blocked || change.reset || (self.session.is_some() && !self.alive.load(Ordering::Acquire)) {
            self.stop();
        }
        self.reconcile_activity(window, cx);
        cx.notify();
    }
    fn activation_changed(&mut self, active: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.window_active == active { return; }
        self.window_active = active;
        if !active {
            self.waiting.clear();
            self.completed = self.sequence;
            for field in self.fields.values_mut() { field.pending = 0; }
            // An executing realm cannot be safely suspended. Its generation
            // and installation lease are revoked before a new one can start.
            if self.busy { self.stop(); }
        }
        self.reconcile_activity(window, cx);
        cx.notify();
    }
    fn reconcile_activity(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy || self.error.is_some() { return; }
        if self.can_run() {
            if self.session.is_none() { self.restart(window, cx); }
            else if self.paused { self.transition(true, window, cx); }
            else { self.pump(window, cx); }
        } else if self.session.is_some() && !self.paused {
            self.transition(false, window, cx);
        }
    }
    fn transition(&mut self, resume: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(executor) = self.session.as_ref().map(|session| session.executor.clone()) else { return; };
        let generation = self.generation;
        self.busy = true;
        let reply = if resume { executor.resume() } else { executor.pause() };
        cx.spawn_in(window, async move |this, cx| {
            let result = cx.background_executor().spawn(async move {
                reply.recv_timeout(Duration::from_secs(8)).map_err(|error| error.to_string())
            }).await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.generation != generation { return; }
                this.busy = false;
                match result {
                    Ok(turn) if turn.accepted => { this.paused = !resume; this.accept(turn, window, cx); }
                    Ok(turn) => this.fail(turn.error.unwrap_or("Interface lifecycle transition failed.".into()), cx),
                    Err(error) => this.fail(error, cx),
                }
                if this.generation == generation { this.reconcile_activity(window, cx); }
            });
        }).detach();
    }
    fn restart(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.stop(); self.error = None; self.notice = None;
        if !self.can_run() { cx.notify(); return; }
        self.alive = Arc::new(AtomicBool::new(true));
        if !interface_lifecycle::register(&self.alive) { cx.notify(); return; }
        self.busy = true;
        let alive = self.alive.clone();
        let studio = self.studio.clone();
        let installation = self.installation.clone();
        let generation = self.generation;
        let draft = self.draft.clone();
        cx.spawn_in(window, async move |this, cx| {
            let result = cx.background_executor().spawn(async move {
                match draft {
                    Some(draft) => studio.open_interface_preview(&installation, draft, alive),
                    None => studio.open_interface(&installation, alive),
                }
            }).await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.generation != generation { return; }
                this.busy = false;
                match result {
                    Ok((session, started)) => {
                        window.set_window_title(&session.title);
                        this.session = Some(session);
                        this.accept(started, window, cx);
                    }
                    Err(error) => this.fail(error.0, cx),
                }
                cx.notify();
            });
        }).detach();
        cx.notify();
    }
    fn accept(&mut self, turn: InterfaceTurn, window: &mut Window, cx: &mut Context<Self>) {
        if self.session.as_ref().is_some_and(|session| session.close_requested.load(Ordering::Acquire)) {
            self.stop(); window.remove_window(); return;
        }
        if let Some(error) = turn.error { self.fail(error, cx); return; }
        if let Some(text) = turn.frame {
            match InterfaceFrame::decode(&text) {
                Ok(frame) if self.frame.as_ref().is_none_or(|old| frame.revision > old.revision) => self.frame = Some(frame),
                Ok(_) => {}
                Err(error) => { self.fail(error, cx); return; }
            }
        }
        self.sync_fields(window, cx);
        cx.notify();
    }
    fn sync_fields(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(frame) = &self.frame else { return; };
        let mut nodes = Vec::new();
        fn visit(nodes: &[InterfaceNode], fields: &mut Vec<InterfaceNode>) {
            for node in nodes {
                if node.tag == "textfield" { fields.push(node.clone()); }
                visit(&node.children, fields);
            }
        }
        visit(&frame.nodes, &mut nodes);
        let keep: HashSet<&str> = nodes.iter().map(|node| node.identity.as_str()).collect();
        self.fields.retain(|identity, _| keep.contains(identity.as_str()));
        self.updating = true;
        for node in &nodes {
            let handler = node.handler("onInput").or_else(|| node.handler("onChange")).unwrap_or_default().to_owned();
            let value = node.props.opt_string("value");
            if self.fields.get(&node.identity).is_some_and(|field| field.handler != handler) { self.fields.remove(&node.identity); }
            if let Some(field) = self.fields.get_mut(&node.identity) {
                let ack = if frame.ack_id.as_deref() == Some(field.handler.as_str()) { frame.ack_sequence } else { 0 };
                if field.pending > 0 && (ack >= field.pending || self.completed >= field.pending) { field.pending = 0; }
                let focused = field.state.read(cx).focus_handle(cx).is_focused(window);
                if field.pending == 0 && !focused && field.state.read(cx).value().to_string() != value {
                    field.state.update(cx, |state, cx| state.set_value(value.clone(), window, cx));
                }
            } else {
                let field = cx.new(|cx| InputState::new(window, cx).placeholder(node.props.opt_string("placeholder")).default_value(value));
                let identity = node.identity.clone();
                let subscription = cx.subscribe_in(&field, window, move |this, field, event: &InputEvent, window, cx| {
                    if this.updating || !matches!(event, InputEvent::Change) { return; }
                    let text = field.read(cx).value().to_string();
                    // Never let a delayed event from a removed entity address a replacement.
                    if this.fields.get(&identity).is_none_or(|current| current.state.entity_id() != field.entity_id()) { return; }
                    let Some(node) = this.node(&identity).cloned() else { return; };
                    let kind = if node.handler("onInput").is_some() { "onInput" } else { "onChange" };
                    let sequence = this.send(&identity, kind, json!(text), true, window, cx);
                    if sequence > 0 {
                        if let Some(current) = this.fields.get_mut(&identity) { current.pending = sequence; }
                    }
                });
                self.fields.insert(node.identity.clone(), Field { state: field, _subscription: subscription, handler, pending: 0 });
            }
        }
        self.updating = false;
    }
    fn node(&self, identity: &str) -> Option<&InterfaceNode> {
        fn find<'a>(nodes: &'a [InterfaceNode], identity: &str, enabled: bool) -> Option<&'a InterfaceNode> {
            for node in nodes {
                let enabled = enabled && !node.props.opt_bool("disabled", false);
                if !enabled { continue; }
                if node.identity == identity { return Some(node); }
                if let Some(found) = find(&node.children, identity, enabled) { return Some(found); }
            }
            None
        }
        find(&self.frame.as_ref()?.nodes, identity, true)
    }
    fn send(&mut self, identity: &str, kind: &str, value: Value, input: bool, window: &mut Window, cx: &mut Context<Self>) -> u64 {
        if !self.can_run() || self.paused || !self.alive.load(Ordering::Acquire) || self.session.is_none() || self.error.is_some() { return 0; }
        let Some(id) = self.node(identity).and_then(|node| node.handler(kind)).map(str::to_owned) else { return 0; };
        let revision = self.frame.as_ref().map(|frame| frame.revision).unwrap_or_default();
        let sequence = if input { self.sequence += 1; self.sequence } else { 0 };
        let mut payload = json!({"revision":revision,"id":id,"kind":kind,"value":value});
        if input { payload["inputSequence"] = json!(sequence); }
        if payload.to_string().len() > 64 * 1024 { return 0; }
        if kind == "onInput" && self.waiting.back().is_some_and(|event| event.id == id && event.kind == kind) { self.waiting.pop_back(); }
        if self.waiting.len() >= 64 {
            self.notice = Some("Interface input queue is full.".into()); cx.notify(); return 0;
        }
        self.waiting.push_back(Event { id, kind: kind.into(), sequence, json: payload });
        self.pump(window, cx);
        sequence
    }
    fn pump(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy || !self.can_run() || self.paused || !self.alive.load(Ordering::Acquire) { return; }
        let Some(executor) = self.session.as_ref().map(|session| session.executor.clone()) else { return; };
        let Some(event) = self.waiting.pop_front() else { return; };
        let generation = self.generation;
        self.busy = true;
        cx.spawn_in(window, async move |this, cx| {
            let sequence = event.sequence;
            let result = cx.background_executor().spawn(async move {
                executor.dispatch(event.json).recv_timeout(Duration::from_secs(8)).map_err(|error| error.to_string())
            }).await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.generation != generation { return; }
                this.busy = false;
                this.completed = this.completed.max(sequence);
                match result {
                    Ok(turn) => this.accept(turn, window, cx),
                    Err(error) => this.fail(error, cx),
                }
                if this.generation == generation { this.pump(window, cx); }
            });
        }).detach();
    }
    fn render_nodes(&self, nodes: &[InterfaceNode], enabled: bool, cx: &mut Context<Self>) -> Vec<AnyElement> {
        nodes.iter().map(|node| self.render_node(node, enabled, cx)).collect()
    }
    fn render_node(&self, node: &InterfaceNode, parent_enabled: bool, cx: &mut Context<Self>) -> AnyElement {
        let enabled = parent_enabled && !node.props.opt_bool("disabled", false);
        let id = SharedString::from(node.identity.clone());
        let spacing = node.props.opt_f64("spacing");
        let spacing = if spacing.is_finite() { spacing.clamp(0.,128.) as f32 } else { 0. };
        let padding = node.props.opt_f64("padding");
        let padding = if padding.is_finite() { padding.clamp(0.,128.) as f32 } else { 0. };
        match node.tag.as_str() {
            "vstack" | "form" | "list" | "scrollview" => {
                let body = v_flex().gap(px(spacing)).p(px(padding)).children(self.render_nodes(&node.children, enabled, cx));
                if node.tag == "scrollview" || node.tag == "list" {
                    div().id(id).max_h(px(500.)).overflow_y_scrollbar().child(body).into_any_element()
                } else { body.into_any_element() }
            }
            "section" => v_flex().gap(px(spacing)).p(px(padding)).child(div().font_semibold().child(SharedString::from(node.props.opt_string("title")))).children(self.render_nodes(&node.children, enabled, cx)).into_any_element(),
            "grid" => {
                let raw = node.props.opt_f64("columns");
                let columns = if raw.is_finite() && raw >= 1. { raw.clamp(1.,8.) as usize } else { 2 };
                let mut rows = v_flex().gap(px(spacing)).p(px(padding));
                for chunk in node.children.chunks(columns) {
                    let mut row = h_flex().gap(px(spacing));
                    for child in chunk { row = row.child(div().flex_1().min_w_0().child(self.render_node(child, enabled, cx))); }
                    for _ in chunk.len()..columns { row = row.child(div().flex_1()); }
                    rows = rows.child(row);
                }
                rows.into_any_element()
            }
            "hstack" => h_flex().gap(px(spacing)).p(px(padding)).children(self.render_nodes(&node.children, enabled, cx)).into_any_element(),
            "text" | "#text" | "label" | "date" => div().p(px(padding)).child(SharedString::from(node.text())).into_any_element(),
            "button" => {
                let identity = node.identity.clone();
                Button::new(id).label(node.text()).primary().disabled(!enabled || node.handler("onClick").is_none())
                    .on_click(cx.listener(move |this, _, window, cx| { this.send(&identity, "onClick", Value::Null, false, window, cx); })).into_any_element()
            }
            "textfield" => self.fields.get(&node.identity).map(|field| {
                Input::new(&field.state).aria_label(node.props.opt_string("accessibilityLabel")).disabled(!enabled).into_any_element()
            }).unwrap_or_else(|| div().into_any_element()),
            "toggle" | "checkbox" => {
                let identity = node.identity.clone();
                let checked = node.props.opt_bool("checked", node.props.opt_bool("value", false));
                let kind = if node.handler("onChange").is_some() { "onChange" } else { "onInput" };
                Button::new(id).label(format!("{} {}", if checked { "☑" } else { "☐" }, node.text())).outline()
                    .disabled(!enabled || node.handler(kind).is_none()).on_click(cx.listener(move |this, _, window, cx| {
                        this.send(&identity, kind, json!(!checked), true, window, cx);
                    })).into_any_element()
            }
            "select" => {
                let current = node.props.opt_string("value");
                let options = node.children.iter().filter(|option| option.tag == "option").map(|option| {
                    let identity = node.identity.clone();
                    let value = option.props.opt_string("value");
                    let label = if current == value { format!("✓ {}", option.text()) } else { option.text() };
                    Button::new(SharedString::from(option.identity.clone())).label(label).outline().disabled(!enabled || node.handler("onChange").is_none())
                        .on_click(cx.listener(move |this, _, window, cx| { this.send(&identity, "onChange", json!(value), false, window, cx); }))
                }).collect::<Vec<_>>();
                h_flex().flex_wrap().gap_1().children(options).into_any_element()
            }
            "progress" => {
                let value = node.props.opt_f64("value");
                let fraction = if value.is_finite() { value.clamp(0., 1.) as f32 } else { 0. };
                div().w(px(200.)).h(px(8.)).rounded_md().bg(cx.theme().border)
                    .child(div().w(px(200. * fraction)).h(px(8.)).rounded_md().bg(cx.theme().foreground)).into_any_element()
            }
            "divider" => div().h(px(1.)).w_full().bg(cx.theme().border).into_any_element(),
            "spacer" => div().flex_1().min_h(px(8.)).into_any_element(),
            _ => div().text_color(cx.theme().danger).child(SharedString::from(format!("Unsupported interface component: {}", node.tag))).into_any_element(),
        }
    }
}
impl Drop for NativeInterfaceView {
    fn drop(&mut self) { self.stop(); }
}
impl Render for NativeInterfaceView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let content = if let Some(error) = &self.error {
            v_flex().gap_3().child(div().text_color(cx.theme().danger).child(SharedString::from(error.clone())))
                .child(Button::new("interface-restart").label("Restart").primary().on_click(cx.listener(|this, _, window, cx| this.restart(window, cx))))
                .child(Button::new("interface-close").label("Back to Widgets").outline().on_click(cx.listener(|this, _, window, _| { this.stop(); window.remove_window(); })))
                .into_any_element()
        } else if let Some(frame) = &self.frame {
            v_flex().gap_2().children(self.render_nodes(&frame.nodes, self.can_run() && !self.paused && self.alive.load(Ordering::Acquire), cx))
                .children(self.notice.as_ref().map(|notice| div().text_color(cx.theme().muted_foreground).child(SharedString::from(notice.clone()))))
                .into_any_element()
        } else { div().child(if self.can_run() { "Opening interface…" } else { "Interface suspended" }).into_any_element() };
        div().id("native-interface").size_full().bg(cx.theme().background).overflow_y_scrollbar().child(v_flex().p_3().child(content))
    }
}
