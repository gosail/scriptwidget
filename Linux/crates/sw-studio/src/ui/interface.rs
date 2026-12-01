//! Native app.jsx presentation. The GPUI thread never evaluates JavaScript.
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use std::time::Duration;
use futures::StreamExt as _;
use super::interface_lifecycle;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{checkbox::Checkbox, switch::Switch,
    slider::{Slider, SliderState, SliderEvent},
    date_picker::{DatePicker, DatePickerState, DatePickerEvent},
    time_field::{TimeField, TimeFieldState, TimeFieldEvent},
    tab::{TabBar, Tab}, chart::{LineChart,BarChart,PieChart}};
use chrono::{DateTime, Local, NaiveDateTime, TimeZone};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::{ActiveTheme as _, Disableable as _, h_flex, v_flex};
use gpui_kit::{AnyElement, App, AppContext as _, Bounds, Context, Entity, Focusable as _, InteractiveElement as _, IntoElement, ParentElement as _, Render, SharedString, Styled as _, Subscription, Task, TitlebarOptions, Window, WindowBounds, WindowOptions, div, px, size};
use serde_json::{Value, json};
use sw_core::{InterfaceFrame, InterfaceNode, InterfaceTurn};
use sw_core::json::ObjectExt;
use crate::model::{InterfaceSession, Studio, Picture};
use super::preview_pane::Shown;
use gpui_kit::img;

fn decode_interface_image(bytes: &[u8]) -> Option<Picture> {
    use image::{ImageFormat, ImageReader};
    let format = image::guess_format(bytes).ok()?;
    if !matches!(format, ImageFormat::Png | ImageFormat::Jpeg) { return None; }
    let reader = || ImageReader::with_format(std::io::Cursor::new(bytes), format);
    let (w,h) = reader().into_dimensions().ok()?;
    if w == 0 || h == 0 || w > 4096 || h > 4096 { return None; }
    let mut decoder = reader();
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(4096); limits.max_image_height = Some(4096); limits.max_alloc = Some(96 * 1024 * 1024);
    decoder.limits(limits);
    let pixels = decoder.decode().ok()?.thumbnail(1024,1024).to_rgba8();
    let (w,h) = pixels.dimensions();
    Some(Picture { pixels: pixels.into_raw(), pixel_width:w, pixel_height:h, width:w as f32, height:h as f32 })
}

/// Open the opted-in application in its own GPUI window. Ordinary Widget
/// previews do not load this view or allocate a persistent realm.
pub(super) fn open(studio: Arc<Studio>, installation: String, cx: &mut App) -> Result<(), String> {
    open_window(studio, installation, None, cx)
}
pub(super) fn open_preview(studio: Arc<Studio>, installation: String, draft: Vec<(String, String)>, cx: &mut App) -> Result<(), String> {
    open_window(studio, installation, Some(draft), cx)
}
fn open_window(studio: Arc<Studio>, installation: String, draft: Option<Vec<(String, String)>>, cx: &mut App) -> Result<(), String> {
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

struct Field<S: 'static = InputState> {
    state: Entity<S>,
    _subscription: Subscription,
    handler: String,
    pending: u64,
}
struct SliderField {
    state: Entity<SliderState>,
    _subscription: Subscription,
    config: (f32,f32,f32),
    handler: String,
    pending: u64,
}
enum DateField {
    Date(Entity<DatePickerState>),
    Time(Entity<TimeFieldState>),
}
struct TemporalField {
    state: DateField,
    _subscription: Subscription,
    handler: String,
    pending: u64,
}
fn local_date(node: &InterfaceNode) -> Option<NaiveDateTime> {
    DateTime::parse_from_rfc3339(&node.props.opt_string("value")).ok().map(|date| date.with_timezone(&Local).naive_local())
}
fn date_result(value: NaiveDateTime) -> Option<String> {
    // Refuse ambiguous/nonexistent local times rather than silently shifting a user's selection.
    Local.from_local_datetime(&value).single().map(|date| date.to_rfc3339())
}
fn slider_config(node: &InterfaceNode) -> ((f32,f32,f32),f32) {
    let read = |name: &str, fallback: f64, min: f64, max: f64| {
        let value = node.props.get(name).and_then(Value::as_f64).filter(|n| n.is_finite()).unwrap_or(fallback);
        value.clamp(min,max) as f32
    };
    let low=read("min",0.,-1000000.,999999.);
    let high=read("max",100.,(low+1.) as f64,1000000.);
    let step=read("step",1.,0.00001,(high-low) as f64);
    ((low,high,step),read("value",low as f64,low as f64,high as f64))
}

// A queued native callback may outlive its rendered control. Validate both
// the event token and the selected option against the current frame.
fn select_event_is_current(node: &InterfaceNode, token: &str, value: &str) -> bool {
    node.tag == "select" && !token.is_empty() &&
        !node.props.opt_bool("disabled", false) &&
        node.handler("onChange") == Some(token) &&
        node.children.iter().any(|option| option.tag == "option" &&
            !option.props.opt_bool("disabled", false) &&
            option.props.get("value").and_then(Value::as_str) == Some(value))
}

// Locate the single modal together with the enabled state inherited from
// every ancestor. The shared runtime independently revokes background events.
fn find_modal(nodes: &[InterfaceNode], parent_enabled: bool) -> Option<(&InterfaceNode, bool)> {
    for node in nodes {
        let enabled = parent_enabled && !node.props.opt_bool("disabled", false);
        if matches!(node.tag.as_str(), "dialog" | "sheet") { return Some((node, enabled)); }
        if let Some(modal) = find_modal(&node.children, enabled) { return Some(modal); }
    }
    None
}

struct Event {
    id: String,
    kind: String,
    sequence: u64,
    json: Value,
    // Selection tokens can survive option-list changes, so preserve the
    // admitted selection identity/value for a second check before dispatch.
    selection: Option<(String, String)>,
}
struct NativeInterfaceView {
    studio: Arc<Studio>,
    installation: String,
    draft: Option<Vec<(String, String)>>,
    alive: Arc<AtomicBool>,
    session: Option<InterfaceSession>,
    frame: Option<InterfaceFrame>,
    fields: HashMap<String, Field>,
    textareas: HashMap<String, Field<TextareaState>>,
    sliders: HashMap<String, SliderField>,
    temporal: HashMap<String, TemporalField>,
    images: HashMap<String, Option<Shown>>,
    image_loading: bool,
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
    fn new(studio: Arc<Studio>, installation: String, draft: Option<Vec<(String, String)>>, window: &mut Window, cx: &mut Context<Self>) -> Self {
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
            fields: HashMap::new(), textareas: HashMap::new(), sliders: HashMap::new(), temporal: HashMap::new(), images: HashMap::new(), image_loading: false, waiting: VecDeque::new(), generation: 0, sequence: 0, completed: 0,
            busy: false, window_active: window.is_window_active(), system_blocked, paused: false,
            _activation: activation, _system_events: system_events, updating: false, error: None, notice: None };
        if view.can_run() { view.restart(window, cx); }
        view
    }
    fn stop(&mut self) {
        self.alive.store(false, Ordering::Release);
        if let Some(session) = self.session.take() { session.executor.close(); }
        self.generation = self.generation.wrapping_add(1);
        self.fields.clear(); self.textareas.clear(); self.sliders.clear(); self.temporal.clear(); self.images.clear(); self.image_loading = false; self.waiting.clear(); self.frame = None; self.busy = false;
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
            for field in self.textareas.values_mut() { field.pending = 0; }
            for field in self.sliders.values_mut() { field.pending = 0; }
            for field in self.temporal.values_mut() { field.pending = 0; }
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
        self.sync_native_fields(window,cx);
        self.sync_images(window, cx);
        cx.notify();
    }
    fn sync_images(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(frame) = &self.frame else { return; };
        let Some(reader) = self.session.as_ref().and_then(|session| session.image_reader.clone()) else { return; };
        fn collect(nodes: &[InterfaceNode], paths: &mut HashSet<String>) {
            for node in nodes {
                if node.tag == "image" { paths.insert(node.props.opt_string("src")); }
                collect(&node.children, paths);
            }
        }
        let mut paths = HashSet::new();
        collect(&frame.nodes, &mut paths);
        self.images.retain(|path,_| paths.contains(path));
        if self.image_loading || paths.len() > 8 { return; }
        let missing: Vec<_> = paths.into_iter().filter(|path| !self.images.contains_key(path)).collect();
        if missing.is_empty() { return; }
        self.image_loading = true;
        let generation = self.generation;
        let alive = self.alive.clone();
        cx.spawn_in(window, async move |this, cx| {
            let result = cx.background_executor().spawn(async move {
                missing.into_iter().map(|path| {
                    let picture = if alive.load(Ordering::Acquire) { reader(&path).and_then(|bytes| decode_interface_image(&bytes)) } else { None };
                    (path,picture)
                }).collect::<Vec<_>>()
            }).await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.generation != generation { return; }
                this.image_loading = false;
                for (path,picture) in result { this.images.insert(path,picture.and_then(Shown::from_picture)); }
                this.sync_images(window,cx);
                cx.notify();
            });
        }).detach();
    }

    fn sync_native_fields(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(frame) = &self.frame else { return; };
        let mut nodes = Vec::new();
        fn collect(nodes: &[InterfaceNode], out: &mut Vec<InterfaceNode>) {
            for node in nodes {
                if matches!(node.tag.as_str(),"slider"|"datepicker"|"timepicker") { out.push(node.clone()); }
                collect(&node.children,out);
            }
        }
        collect(&frame.nodes,&mut nodes);
        let keep: HashSet<_> = nodes.iter().map(|n| n.identity.as_str()).collect();
        self.sliders.retain(|key,_| keep.contains(key.as_str()));
        self.temporal.retain(|key,_| keep.contains(key.as_str()));
        self.updating=true;
        for node in nodes {
            let identity=node.identity.clone();
            let handler=node.handler("onInput").or_else(||node.handler("onChange")).unwrap_or_default().to_owned();
            if node.tag=="slider" {
                let (config,value)=slider_config(&node);
                if self.sliders.get(&identity).is_some_and(|field| field.config!=config||field.handler!=handler) { self.sliders.remove(&identity); }
                if let Some(field)=self.sliders.get_mut(&identity) {
                    if field.pending<=self.completed {field.pending=0;}
                    if field.pending==0 && (field.state.read(cx).value().start()-value).abs()>f32::EPSILON {field.state.update(cx,|state,cx|state.set_value(value,window,cx));}
                    continue;
                }
                let (low,high,step)=config;
                let state=cx.new(|_|SliderState::new().min(low).max(high).step(step).default_value(value));
                let key=identity.clone();
                let subscription=cx.subscribe_in(&state,window,move |this,state,event:&SliderEvent,window,cx|{
                    if this.updating||this.sliders.get(&key).is_none_or(|field|field.state.entity_id()!=state.entity_id()){return;}
                    let Some(node)=this.node(&key) else {return;};
                    let (kind,value)=match event {
                        SliderEvent::Change(value) if node.handler("onInput").is_some()=>("onInput",value.start()),
                        SliderEvent::Release(value) if node.handler("onChange").is_some()=>("onChange",value.start()),
                        _=>return,
                    };
                    let sequence=this.send(&key,kind,json!(value),true,window,cx);
                    if sequence>0 {if let Some(field)=this.sliders.get_mut(&key){field.pending=sequence;}}
                });
                self.sliders.insert(identity,SliderField{state,_subscription:subscription,config,handler,pending:0});
                continue;
            }
            let Some(value)=local_date(&node) else {self.temporal.remove(&identity);continue;};
            if self.temporal.get(&identity).is_some_and(|f|f.handler!=handler){self.temporal.remove(&identity);}
            if let Some(field)=self.temporal.get_mut(&identity){
                if field.pending<=self.completed{field.pending=0;}
                if field.pending==0 {
                    match &field.state {
                        DateField::Date(state) if state.read(cx).date_time().start().map(|d|d.date())!=Some(value.date())=>state.update(cx,|state,cx|state.set_date(value.date(),window,cx)),
                        DateField::Time(state) if state.read(cx).time()!=value.time()=>state.update(cx,|state,cx|state.set_time(value.time(),window,cx)),
                        _=>{}
                    }
                }
                continue;
            }
            let key=identity.clone();
            let (state,subscription)=if node.tag=="datepicker" {
                let state=cx.new(|cx|{let mut state=DatePickerState::new(window,cx);state.set_date(value.date(),window,cx);state});
                let subscription=cx.subscribe_in(&state,window,move |this,state,event:&DatePickerEvent,window,cx|{
                    if this.updating||!this.temporal.get(&key).is_some_and(|f|matches!(&f.state,DateField::Date(current) if current.entity_id()==state.entity_id())){return;}
                    let DatePickerEvent::Change(date)=event;
                    let Some(value)=this.node(&key).and_then(local_date).and_then(|old|date.start().and_then(|d|date_result(d.date().and_time(old.time())))) else {return;};
                    let sequence=this.send(&key,"onChange",json!(value),true,window,cx);
                    if sequence>0 {if let Some(field)=this.temporal.get_mut(&key){field.pending=sequence;}}
                });
                (DateField::Date(state),subscription)
            }else{
                let state=cx.new(|cx|{let mut state=TimeFieldState::new(window,cx);state.set_time(value.time(),window,cx);state});
                let subscription=cx.subscribe_in(&state,window,move |this,state,event:&TimeFieldEvent,window,cx|{
                    if this.updating||!this.temporal.get(&key).is_some_and(|f|matches!(&f.state,DateField::Time(current) if current.entity_id()==state.entity_id())){return;}
                    let TimeFieldEvent::Change(time)=event;
                    let Some(value)=this.node(&key).and_then(local_date).and_then(|old|date_result(old.date().and_time(*time))) else {return;};
                    let sequence=this.send(&key,"onChange",json!(value),true,window,cx);
                    if sequence>0 {if let Some(field)=this.temporal.get_mut(&key){field.pending=sequence;}}
                });
                (DateField::Time(state),subscription)
            };
            self.temporal.insert(identity,TemporalField{state,_subscription:subscription,handler,pending:0});
        }
        self.updating=false;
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
                let acknowledged = field.pending > 0 && ack >= field.pending;
                if field.pending > 0 && (acknowledged || self.completed >= field.pending) { field.pending = 0; }
                let focused = field.state.read(cx).focus_handle(cx).is_focused(window);
                // Only a matching acknowledgement can update a focused
                // editor; unrelated frames must leave a newer draft intact.
                if field.pending == 0 && (!focused || acknowledged) && field.state.read(cx).value().to_string() != value {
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
        self.sync_textareas(window, cx);
    }
    fn sync_textareas(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(frame) = &self.frame else { return; };
        let mut nodes = Vec::new();
        fn visit(nodes: &[InterfaceNode], fields: &mut Vec<InterfaceNode>) {
            for node in nodes {
                if node.tag == "textarea" { fields.push(node.clone()); }
                visit(&node.children, fields);
            }
        }
        visit(&frame.nodes, &mut nodes);
        let keep: HashSet<&str> = nodes.iter().map(|node| node.identity.as_str()).collect();
        self.textareas.retain(|identity, _| keep.contains(identity.as_str()));
        self.updating = true;
        for node in &nodes {
            let handler = node.handler("onInput").or_else(|| node.handler("onChange")).unwrap_or_default().to_owned();
            let value = node.props.opt_string("value");
            if self.textareas.get(&node.identity).is_some_and(|field| field.handler != handler) { self.textareas.remove(&node.identity); }
            if let Some(field) = self.textareas.get_mut(&node.identity) {
                let ack = if frame.ack_id.as_deref() == Some(field.handler.as_str()) { frame.ack_sequence } else { 0 };
                let acknowledged = field.pending > 0 && ack >= field.pending;
                if field.pending > 0 && (acknowledged || self.completed >= field.pending) { field.pending = 0; }
                let focused = field.state.read(cx).focus_handle(cx).is_focused(window);
                // Only a matching acknowledgement can update a focused
                // editor; unrelated frames must leave a newer draft intact.
                if field.pending == 0 && (!focused || acknowledged) && field.state.read(cx).value().to_string() != value {
                    field.state.update(cx, |state, cx| state.set_value(value.clone(), window, cx));
                }
            } else {
                let field = cx.new(|cx| TextareaState::new(window, cx).rows(4).placeholder(node.props.opt_string("placeholder")).default_value(value));
                let identity = node.identity.clone();
                let subscription = cx.subscribe_in(&field, window, move |this, field, event: &InputEvent, window, cx| {
                    if this.updating || !matches!(event, InputEvent::Change) { return; }
                    let text = field.read(cx).value().to_string();
                    // Never let a delayed event from a removed entity address a replacement.
                    if this.textareas.get(&identity).is_none_or(|current| current.state.entity_id() != field.entity_id()) { return; }
                    let Some(node) = this.node(&identity).cloned() else { return; };
                    let kind = if node.handler("onInput").is_some() { "onInput" } else { "onChange" };
                    let sequence = this.send(&identity, kind, json!(text), true, window, cx);
                    if sequence > 0 {
                        if let Some(current) = this.textareas.get_mut(&identity) { current.pending = sequence; }
                    }
                });
                self.textareas.insert(node.identity.clone(), Field { state: field, _subscription: subscription, handler, pending: 0 });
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
        let Some(node) = self.node(identity) else { return 0; };
        let Some(id) = node.handler(kind).map(str::to_owned) else { return 0; };
        let selection = if node.tag == "select" && kind == "onChange" {
            let Some(selected) = value.as_str() else { return 0; };
            if !select_event_is_current(node, &id, selected) { return 0; }
            Some((identity.to_owned(), selected.to_owned()))
        } else { None };
        let revision = self.frame.as_ref().map(|frame| frame.revision).unwrap_or_default();
        let sequence = if input { self.sequence += 1; self.sequence } else { 0 };
        let mut payload = json!({"revision":revision,"id":id,"kind":kind,"value":value});
        if input { payload["inputSequence"] = json!(sequence); }
        if payload.to_string().len() > 64 * 1024 { return 0; }
        if kind == "onInput" && self.waiting.back().is_some_and(|event| event.id == id && event.kind == kind) { self.waiting.pop_back(); }
        if self.waiting.len() >= 64 {
            self.notice = Some("Interface input queue is full.".into()); cx.notify(); return 0;
        }
        self.waiting.push_back(Event { id, kind: kind.into(), sequence, json: payload, selection });
        self.pump(window, cx);
        sequence
    }
    fn send_selection(&mut self, identity: &str, token: &str, value: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.node(identity).is_some_and(|node| select_event_is_current(node, token, value)) {
            self.send(identity, "onChange", json!(value), false, window, cx);
        }
    }
    fn pump(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy || !self.can_run() || self.paused || !self.alive.load(Ordering::Acquire) { return; }
        let Some(executor) = self.session.as_ref().map(|session| session.executor.clone()) else { return; };
        let event = loop {
            let Some(event) = self.waiting.pop_front() else { return; };
            if let Some((identity, value)) = &event.selection {
                if !self.node(identity).is_some_and(|node| select_event_is_current(node, &event.id, value)) {
                    continue;
                }
            }
            break event;
        };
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
            "zstack" => {
                // A single grid cell contributes the intrinsic sizes of all
                // layers; later siblings paint above the earlier ones.
                // Keep the normal native controls and stable identities.
                let alignment = node.props.opt_string("alignment");
                let mut stack = div().grid().grid_cols(1).grid_rows(1).p(px(padding));
                if node.props.opt_string("frame") == "max" { stack = stack.w_full(); }
                for child in &node.children {
                    let mut layer = v_flex().col_start(1).col_end(2).row_start(1).row_end(2).min_w_0();
                    layer = match alignment.as_str() {
                        "leading" | "topLeading" | "bottomLeading" => layer.items_start(),
                        "trailing" | "topTrailing" | "bottomTrailing" => layer.items_end(),
                        _ => layer.items_center(),
                    };
                    layer = match alignment.as_str() {
                        "top" | "topLeading" | "topTrailing" => layer.justify_start(),
                        "bottom" | "bottomLeading" | "bottomTrailing" => layer.justify_end(),
                        _ => layer.justify_center(),
                    };
                    stack = stack.child(layer.child(self.render_node(child, enabled, cx)));
                }
                stack.into_any_element()
            }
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
                let token = node.handler("onClick").unwrap_or_default().to_owned();
                Button::new(id).label(node.text()).primary().disabled(!enabled || token.is_empty())
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if !token.is_empty() && this.node(&identity).and_then(|node| node.handler("onClick")) == Some(token.as_str()) {
                            this.send(&identity, "onClick", Value::Null, false, window, cx);
                        }
                    })).into_any_element()
            }
            "dialog" | "sheet" => {
                let identity = node.identity.clone();
                let token = node.handler("onChange").unwrap_or_default().to_owned();
                let mut header = h_flex().gap_2().child(div().flex_1().font_semibold()
                    .child(SharedString::from(node.props.opt_string("title"))));
                if !token.is_empty() {
                    header = header.child(Button::new(SharedString::from(format!("{}-dismiss", node.identity))).label("Close").outline().disabled(!enabled)
                        .on_click(cx.listener(move |this, _, window, cx| {
                            if this.node(&identity).and_then(|node| node.handler("onChange")) == Some(token.as_str()) {
                                this.send(&identity, "onChange", json!(false), false, window, cx);
                            }
                        })));
                }
                v_flex().w_full().max_w(px(if node.tag == "sheet" { 760. } else { 520. }))
                    .rounded_md().border_1().border_color(cx.theme().border).bg(cx.theme().background).p_4().gap_3()
                    .child(header)
                    .child(div().id(id).max_h(px(500.)).overflow_y_scrollbar()
                        .child(v_flex().gap(px(spacing)).p(px(padding)).children(self.render_nodes(&node.children, enabled, cx))))
                    .into_any_element()
            }
            "textfield" => self.fields.get(&node.identity).map(|field| {
                Input::new(&field.state).aria_label(node.props.opt_string("accessibilityLabel")).disabled(!enabled || field.handler.is_empty()).into_any_element()
            }).unwrap_or_else(|| div().into_any_element()),
            "textarea" => self.textareas.get(&node.identity).map(|field| {
                Textarea::new(&field.state).aria_label(node.props.opt_string("accessibilityLabel"))
                    .disabled(!enabled || field.handler.is_empty()).into_any_element()
            }).unwrap_or_else(|| div().into_any_element()),
            "toggle" | "checkbox" => {
                let identity = node.identity.clone();
                let checked = node.props.opt_bool("checked", node.props.opt_bool("value", false));
                let kind = if node.handler("onChange").is_some() { "onChange" } else { "onInput" };
                let token=node.handler(kind).unwrap_or_default().to_owned();
                let label=node.text();
                let accessibility=node.props.opt_string("accessibilityLabel");
                let disabled=!enabled||token.is_empty();
                let change=cx.listener(move |this, value:&bool,window,cx|{
                    if this.node(&identity).and_then(|node|node.handler(kind))==Some(token.as_str()){
                        this.send(&identity,kind,json!(*value),true,window,cx);
                    }
                });
                if node.tag=="checkbox" { Checkbox::new(id).label(label).checked(checked).accessibility_label(accessibility).disabled(disabled).on_change(change).into_any_element() }
                else { Switch::new(id).label(label).checked(checked).accessibility_label(accessibility).disabled(disabled).on_change(change).into_any_element() }
            }
            "slider" => self.sliders.get(&node.identity).map(|field| Slider::new(&field.state)
                .disabled(!enabled||field.handler.is_empty()).accessibility_label(node.props.opt_string("accessibilityLabel")).into_any_element()).unwrap_or_else(||div().into_any_element()),
            "datepicker"|"timepicker" => self.temporal.get(&node.identity).map(|field| match &field.state {
                DateField::Date(state)=>DatePicker::new(state).disabled(!enabled||field.handler.is_empty()).into_any_element(),
                DateField::Time(state)=>TimeField::new(state).disabled(!enabled||field.handler.is_empty()).into_any_element(),
            }).unwrap_or_else(||div().child("Invalid date picker value").into_any_element()),
            "select" => {
                let current = node.props.opt_string("value");
                if node.props.opt_string("presentation")=="tabs" {
                    let options:Vec<_>=node.children.iter().filter(|option|option.tag=="option").collect();
                    let values:Vec<_>=options.iter().map(|option|option.props.opt_string("value")).collect();
                    let selected=values.iter().position(|value|value==&current).unwrap_or(0);
                    let identity=node.identity.clone();
                    let token=node.handler("onChange").unwrap_or_default().to_owned();
                    return TabBar::new(id).selected_index(selected)
                        .children(options.iter().map(|option|Tab::new().label(option.text()).disabled(!enabled||token.is_empty()||option.props.opt_bool("disabled", false))))
                        .on_click(cx.listener(move |this,index:&usize,window,cx|{
                            if let Some(value)=values.get(*index){this.send_selection(&identity,&token,value,window,cx);}
                        })).into_any_element();
                }
                let options = node.children.iter().filter(|option| option.tag == "option").map(|option| {
                    let identity = node.identity.clone();
                    let value = option.props.opt_string("value");
                    let label = if current == value { format!("✓ {}", option.text()) } else { option.text() };
                    let token = node.handler("onChange").unwrap_or_default().to_owned();
                    Button::new(SharedString::from(option.identity.clone())).label(label).outline().disabled(!enabled || token.is_empty() || option.props.opt_bool("disabled", false))
                        .on_click(cx.listener(move |this, _, window, cx| { this.send_selection(&identity, &token, &value, window, cx); }))
                }).collect::<Vec<_>>();
                if node.props.opt_string("presentation")=="sidebar" {v_flex().w(px(160.)).gap_1().children(options).into_any_element()} else {h_flex().flex_wrap().gap_1().children(options).into_any_element()}
            }
            "image" => {
                let source = node.props.opt_string("src");
                let bounded = |key: &str, fallback: f32, max: f32| {
                    let raw = node.props.opt_f64(key);
                    if raw.is_finite() && raw > 0. { (raw as f32).clamp(1.,max) } else { fallback }
                };
                let max_width = bounded("width", 480., 480.);
                let max_height = bounded("height", 320., 320.);
                match self.images.get(&source) {
                    Some(Some(shown)) => {
                        let (width,height) = shown.fitted(max_width,max_height);
                        img(shown.image.clone()).w(px(width)).h(px(height)).into_any_element()
                    }
                    Some(None) => div().child("Image unavailable").into_any_element(),
                    None => div().child("Loading image…").into_any_element(),
                }
            }
            "chartplot" => {
                let points: Vec<(String,f64,usize)> = node.props.get("data").and_then(Value::as_array).into_iter().flatten().enumerate()
                    .filter_map(|(index,row)|Some((row.get("label")?.as_str()?.to_owned(),row.get("value")?.as_f64()?,index))).collect();
                let accent=cx.theme().primary;
                let chart=match node.props.opt_string("type").as_str(){
                    "line"=>LineChart::new(points).id(id).x(|p|p.0.clone()).y(|p|p.1).stroke(accent).linear().appear(false).into_any_element(),
                    "bar"=>BarChart::new(points).id(id).band(|p|p.0.clone()).value(|p|p.1).fill(move |_,_,_,_|accent).value_axis(true).appear(false).into_any_element(),
                    "pie"=>PieChart::new(points).id(id).value(|p|p.1 as f32).outer_radius(90.).label(|p|p.0.clone().into())
                        .color(|p|gpui_kit::rgb([0x4f86c6,0x46a69c,0xd8974a,0xab6ec6,0xd06868,0x859249][p.2%6])).appear(false).into_any_element(),
                    _=>div().into_any_element()
                };
                div().w_full().h(px(240.)).child(chart).into_any_element()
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
        if self.error.is_none() {
            if let Some((modal, enabled)) = self.frame.as_ref().and_then(|frame| find_modal(&frame.nodes,
                self.can_run() && !self.paused && self.alive.load(Ordering::Acquire))) {
                // In-window modal presentation: background views are not
                // mounted while the modal is visible, including focus targets.
                let mut layout = v_flex().size_full().items_center().p_3().child(div().flex_1());
                layout = layout.child(self.render_node(modal, enabled, cx));
                if modal.tag == "dialog" { layout = layout.child(div().flex_1()); }
                return div().id("native-interface-modal").size_full().bg(cx.theme().background).child(layout).into_any_element();
            }
        }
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
        div().id("native-interface").size_full().bg(cx.theme().background).overflow_y_scrollbar().child(v_flex().p_3().child(content)).into_any_element()
    }
}

#[cfg(test)]
mod image_tests {
    use super::{decode_interface_image, find_modal, select_event_is_current};
    use serde_json::json;
    use sw_core::InterfaceFrame;

    #[test]
    fn selection_rejects_removed_disabled_or_replaced_targets() {
        let frame = InterfaceFrame::decode(&json!({"revision":2,"tree":{
            "tag":"select","props":{},"events":{"onChange":"e2"},"children":[
                {"tag":"option","props":{"value":"a"},"events":{},"children":["A"]},
                {"tag":"option","props":{"value":"b","disabled":true},"events":{},"children":["B"]}
            ]
        }}).to_string()).unwrap();
        let node = &frame.nodes[0];
        assert!(select_event_is_current(node, "e2", "a"));
        assert!(!select_event_is_current(node, "e1", "a"));
        assert!(!select_event_is_current(node, "e2", "removed"));
        assert!(!select_event_is_current(node, "e2", "b"));
        assert!(!select_event_is_current(node, "", "a"));
        let mut disabled = node.clone();
        disabled.props.insert("disabled".into(), json!(true));
        assert!(!select_event_is_current(&disabled, "e2", "a"));
        let mut replacement = node.clone();
        replacement.tag = "button".into();
        assert!(!select_event_is_current(&replacement, "e2", "a"));
    }
    #[test]
    fn modal_inherits_disabled_ancestor_and_runtime_state() {
        let frame = InterfaceFrame::decode(&json!({"revision":1,"tree":{"tag":"vstack","props":{"disabled":true},"events":{},"children":[
            {"tag":"sheet","props":{"open":true},"events":{},"children":[]}
        ]}}).to_string()).unwrap();
        let (node, enabled) = find_modal(&frame.nodes, true).unwrap();
        assert_eq!(node.tag, "sheet");
        assert!(!enabled);
        let mut nodes = frame.nodes.clone();
        nodes[0].props.remove("disabled");
        assert!(find_modal(&nodes, true).unwrap().1);
        assert!(!find_modal(&nodes, false).unwrap().1);
        assert!(find_modal(&[], true).is_none());
    }
    #[test]
    fn refuses_non_image_and_oversized_header() {
        assert!(decode_interface_image(b"not an image").is_none());
        // PNG signature + IHDR with dimensions above the permitted ceiling.
        let data = [137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,1,0,0,0,0,0,1,8,6,0,0,0,0,0,0,0];
        assert!(decode_interface_image(&data).is_none());
    }
}
