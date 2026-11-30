//! Persistent native app.jsx execution. No UI or browser engine is involved.
//! The realm lives on its own QuickJS thread; the UI exchanges JSON only.
use std::cell::RefCell;
use std::collections::HashSet;
use std::sync::{Arc, atomic::{AtomicBool, Ordering}, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sw_quickjs::{Engine, HostResult, JS_THREAD_STACK};
use crate::shared_scripts::SharedScripts;

const BUDGET: Duration = Duration::from_secs(5);
const FRAME_BYTES: usize = 512 * 1024;
const EVENT_BYTES: usize = 64 * 1024;
const MAX_RPC: usize = 16;

pub type RpcCompletion = Box<dyn FnOnce(Result<Value, String>) + Send>;

/// A native, turn-scoped capability. Only the executor can mint one.
/// Cloning it does not extend the lifetime of the original turn.
#[derive(Clone)]
pub struct InterfaceActionLease(Arc<AtomicBool>);
impl InterfaceActionLease {
    pub fn is_active(&self) -> bool { self.0.load(Ordering::Acquire) }
}
struct ActionTurn(InterfaceActionLease);
impl Drop for ActionTurn {
    fn drop(&mut self) { self.0.0.store(false, Ordering::Release); }
}
fn action_event(frame: &crate::interface_frame::InterfaceFrame, event: &Value) -> bool {
    let Some(kind @ ("onClick" | "onSubmit")) = event["kind"].as_str() else { return false; };
    let Some(id) = event["id"].as_str() else { return false; };
    if !event["revision"].as_u64().is_some_and(|revision| revision > 0 && revision <= frame.revision) { return false; }
    fn contains(nodes: &[crate::interface_frame::InterfaceNode], kind: &str, id: &str) -> bool {
        nodes.iter().any(|node| node.props.get("disabled").and_then(Value::as_bool) != Some(true)
            && (node.handler(kind) == Some(id) || contains(&node.children, kind, id)))
    }
    contains(&frame.nodes, kind, id)
}

/// Explicit capabilities only. Implementations validate the live installation and grants.
/// Long-running operations must return promptly and cooperate with cancellation.
pub trait InterfaceRpc: Send + Sync + 'static {
    fn methods(&self) -> Vec<String>;
    fn invoke(&self, method: &str, args: Value, cancelled: Arc<AtomicBool>, done: RpcCompletion);
    fn invoke_with_action(&self, method: &str, args: Value, cancelled: Arc<AtomicBool>, _action: Option<InterfaceActionLease>, done: RpcCompletion) {
        self.invoke(method, args, cancelled, done);
    }
}

/// No production capability is granted to editor preview realms.
pub struct IsolatedInterfaceRpc;
impl InterfaceRpc for IsolatedInterfaceRpc {
    fn methods(&self) -> Vec<String> { vec!["preview.local".into()] }
    fn invoke(&self, _: &str, _: Value, _: Arc<AtomicBool>, done: RpcCompletion) {
        done(Err("[interface:preview_denied]".into()));
    }
}

#[derive(Debug)]
pub struct InterfaceTurn {
    pub accepted: bool,
    pub frame: Option<String>,
    pub error: Option<String>,
}
impl InterfaceTurn {
    fn denied(message: &str) -> Self {
        Self { accepted: false, frame: None, error: Some(message.chars().take(512).collect()) }
    }
}

struct Job {
    kind: &'static str,
    first: Option<String>,
    second: Option<String>,
    done: mpsc::Sender<InterfaceTurn>,
}

pub struct NativeInterfaceExecutor {
    jobs: mpsc::SyncSender<Job>,
    closed: Arc<AtomicBool>,
    busy: Arc<AtomicBool>,
    foreground: Arc<AtomicBool>,
}

impl NativeInterfaceExecutor {
    pub fn new(
        scripts: Arc<SharedScripts>,
        owner: Arc<dyn Fn() -> bool + Send + Sync>,
        rpc: Arc<dyn InterfaceRpc>,
    ) -> std::io::Result<Self> {
        let methods: HashSet<String> = rpc.methods().into_iter().collect();
        if methods.len() > 64 || methods.iter().any(|name| !valid_method(name)) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid interface capabilities"));
        }
        let mut random = [0u8; 32];
        getrandom::fill(&mut random).map_err(|error| std::io::Error::other(error.to_string()))?;
        let token: String = random.iter().map(|b| format!("{b:02x}")).collect();
        let (jobs, queue) = mpsc::sync_channel::<Job>(1);
        let closed = Arc::new(AtomicBool::new(false));
        let busy = Arc::new(AtomicBool::new(false));
        let foreground = Arc::new(AtomicBool::new(true));
        let (worker_closed, worker_busy, worker_foreground) = (closed.clone(), busy.clone(), foreground.clone());
        std::thread::Builder::new().name("scriptwidget-interface".into()).stack_size(JS_THREAD_STACK).spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                run_lane(scripts, owner, rpc, methods, token, &queue, &worker_closed, &worker_busy, &worker_foreground);
            }));
            worker_closed.store(true, Ordering::Release);
            worker_busy.store(false, Ordering::Release);
            // A queued caller must not wait indefinitely after an engine failure.
            while let Ok(job) = queue.try_recv() {
                let _ = job.done.send(InterfaceTurn::denied("[interface:closed]"));
            }
            if result.is_err() { /* JS and host resources were dropped on their owning thread. */ }
        })?;
        Ok(Self { jobs, closed, busy, foreground })
    }

    pub fn start(&self, prepared: Value, route: Value) -> mpsc::Receiver<InterfaceTurn> {
        self.submit("start", Some(prepared.to_string()), Some(route.to_string()))
    }
    pub fn dispatch(&self, event: Value) -> mpsc::Receiver<InterfaceTurn> {
        self.submit("dispatch", Some(event.to_string()), None)
    }
    pub fn pause(&self) -> mpsc::Receiver<InterfaceTurn> {
        self.foreground.store(false, Ordering::Release);
        // Busy continuations cannot cross the foreground boundary.
        if self.busy.load(Ordering::Acquire) { self.close(); }
        self.submit("pause", None, None)
    }
    pub fn resume(&self) -> mpsc::Receiver<InterfaceTurn> { self.submit("resume", None, None) }
    pub fn close(&self) {
        self.foreground.store(false, Ordering::Release);
        self.closed.store(true, Ordering::Release);
    }
    fn submit(&self, kind: &'static str, first: Option<String>, second: Option<String>) -> mpsc::Receiver<InterfaceTurn> {
        let (done, result) = mpsc::channel();
        if self.closed.load(Ordering::Acquire) || self.busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
            let _ = done.send(InterfaceTurn::denied("[interface:busy_or_closed]"));
            return result;
        }
        let job = Job { kind, first, second, done };
        if let Err(error) = self.jobs.try_send(job) {
            self.busy.store(false, Ordering::Release);
            let job = match error { mpsc::TrySendError::Full(job) | mpsc::TrySendError::Disconnected(job) => job };
            let _ = job.done.send(InterfaceTurn::denied("[interface:closed]"));
        }
        result
    }
}
impl Drop for NativeInterfaceExecutor {
    fn drop(&mut self) { self.close(); }
}

fn valid_method(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.as_bytes()[0].is_ascii_lowercase() &&
        name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.')
}

// Preserve stable, explicitly known codes without forwarding potentially
// private paths, native exception text, or untrusted service response bodies.
fn public_rpc_error(error: &str) -> &'static str {
    let code = error.split_once(']').map(|(head, _)| head);
    match code {
        Some("[music_permission") => "[music_permission]",
        Some("[music_unavailable") => "[music_unavailable]",
        Some("[music_snapshot") => "[music_snapshot]",
        Some("[timeline_read_only") => "[timeline_read_only]",
        Some("[permission_denied") => "[permission_denied]",
        Some("[invalid_options") => "[invalid_options]",
        Some("[unavailable") => "[unavailable]",
        Some("[query_limit") => "[query_limit]",
        Some("[read_only") => "[read_only]",
        Some("[scope_changed") => "[scope_changed]",
        Some("[limit_exceeded") => "[limit_exceeded]",
        Some("[outcome_unknown") => "[outcome_unknown]",
        Some("[request_conflict") => "[request_conflict]",
        Some("[interface:cancelled") | Some("[storage:cancelled") => "[interface:cancelled]",
        Some("[interface:identity_changed") => "[interface:identity_changed]",
        Some("[interface:user_action_required") => "[interface:user_action_required]",
        Some("[interface:invalid_arguments") => "[interface:invalid_arguments]",
        Some("[interface:bridge_denied") => "[interface:bridge_denied]",
        Some("[interface:bridge_timeout") => "[interface:bridge_timeout]",
        Some("[interface:invalid_key") => "[interface:invalid_key]",
        Some("[interface:payload_limit") => "[interface:payload_limit]",
        _ => "[interface:bridge_error]",
    }
}

#[derive(Default)]
struct State {
    turn: String,
    frame: Option<String>,
    completion: Option<Value>,
    failure: Option<String>,
    last_revision: u64,
    last_frame: Option<crate::interface_frame::InterfaceFrame>,
    action: Option<InterfaceActionLease>,
    last_rpc: u64,
    pending: HashSet<u64>,
}

#[allow(clippy::too_many_arguments)]
fn run_lane(
    scripts: Arc<SharedScripts>, owner: Arc<dyn Fn() -> bool + Send + Sync>,
    rpc: Arc<dyn InterfaceRpc>, methods: HashSet<String>, token: String,
    queue: &mpsc::Receiver<Job>, closed: &Arc<AtomicBool>, busy: &AtomicBool, foreground: &AtomicBool,
) {
    let state = RefCell::new(State::default());
    let (delivery, replies) = mpsc::sync_channel::<(u64, String)>(MAX_RPC);
    let check_owner = || {
        if closed.load(Ordering::Acquire) || !owner() { Err("[interface:identity_changed]".to_owned()) } else { Ok(()) }
    };
    let host = |operation: &str, payload: Option<&str>| -> HostResult {
        check_owner()?;
        let data = payload.unwrap_or_default();
        if data.len() > 1024 * 1024 { return Err("[interface:payload_limit]".into()); }
        let mut state = state.borrow_mut();
        if state.turn.is_empty() { return Err("[interface:no_operation]".into()); }
        match operation {
            "interface.frame" => {
                if !foreground.load(Ordering::Acquire) || state.turn == "pause" { return Err("[interface:paused]".into()); }
                if data.len() > FRAME_BYTES { return Err("[interface:payload_limit]".into()); }
                let frame: Value = serde_json::from_str(data).map_err(|_| "[interface:invalid_frame]")?;
                let revision = frame["revision"].as_u64().ok_or("[interface:invalid_frame]")?;
                if revision <= state.last_revision || frame.get("tree").is_none() { return Err("[interface:invalid_frame]".into()); }
                state.last_frame = Some(crate::interface_frame::InterfaceFrame::decode(data)?);
                state.last_revision = revision;
                state.frame = Some(data.to_owned());
            }
            "interface.complete" => {
                let done: Value = serde_json::from_str(data).map_err(|_| "[interface:invalid_completion]")?;
                if state.completion.is_some() || done["kind"].as_str() != Some(state.turn.as_str()) || !done["ok"].is_boolean() {
                    return Err("[interface:invalid_completion]".into());
                }
                state.completion = Some(done);
            }
            "interface.error" => { state.failure = Some(data.chars().take(512).collect()); }
            "interface.invoke" => {
                if !foreground.load(Ordering::Acquire) || state.turn == "pause" { return Err("[interface:paused]".into()); }
                let request: Value = serde_json::from_str(data).map_err(|_| "[interface:invalid_arguments]")?;
                let id = request["id"].as_u64().ok_or("[interface:invalid_request]")?;
                let method = request["method"].as_str().ok_or("[interface:bridge_denied]")?;
                if id <= state.last_rpc || state.pending.len() >= MAX_RPC || !methods.contains(method) { return Err("[interface:bridge_denied]".into()); }
                let args = request["args"].as_str().ok_or("[interface:invalid_arguments]")?;
                if args.len() > FRAME_BYTES { return Err("[interface:payload_limit]".into()); }
                let args = serde_json::from_str(args).map_err(|_| "[interface:invalid_arguments]")?;
                state.last_rpc = id; state.pending.insert(id);
                let action = state.action.clone().filter(InterfaceActionLease::is_active);
                drop(state);
                let deliver = delivery.clone();
                let cancelled = closed.clone();
                rpc.invoke_with_action(method, args, closed.clone(), action, Box::new(move |result| {
                    if cancelled.load(Ordering::Acquire) { return; }
                    let response = match result {
                        Ok(value) => json!({"ok":true,"value":value}),
                        Err(error) => json!({"ok":false,"error":public_rpc_error(&error)}),
                    }.to_string();
                    let response = if response.len() > FRAME_BYTES { r#"{"ok":false,"error":"[interface:payload_limit]"}"#.into() } else { response };
                    let _ = deliver.try_send((id, response));
                }));
            }
            _ => return Err("[interface:bridge_denied]".into()),
        }
        Ok(None)
    };

    let mut engine = None;
    let mut phase = "idle";
    while !closed.load(Ordering::Acquire) {
        let job = match queue.recv_timeout(Duration::from_millis(50)) {
            Ok(job) => job,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => break,
        };
        let result = (|| -> Result<InterfaceTurn, String> {
            check_owner()?;
            let valid = match job.kind {
                "start" => phase == "idle" && foreground.load(Ordering::Acquire),
                "dispatch" => phase == "ready" && foreground.load(Ordering::Acquire),
                "pause" => phase == "ready",
                "resume" => phase == "paused",
                _ => false,
            };
            if !valid { return Ok(InterfaceTurn::denied("[interface:invalid_phase]")); }
            let limit = if job.kind == "start" { 32 * 1024 * 1024 } else { EVENT_BYTES };
            if job.first.as_ref().is_some_and(|s| s.len() > limit) || job.second.as_ref().is_some_and(|s| s.len() > 8192) { return Err("[interface:payload_limit]".into()); }
            if job.kind == "resume" { foreground.store(true, Ordering::Release); }
            // Native admission consults the last validated frame rather than
            // trusting a kind or action flag in RPC arguments. RAII revokes
            // on every return, timeout, panic and rejected dispatch.
            let _action_turn = {
                let mut current = state.borrow_mut();
                let lease = if job.kind == "dispatch" && current.last_frame.as_ref().is_some_and(|frame|
                    job.first.as_deref().and_then(|raw| serde_json::from_str::<Value>(raw).ok()).is_some_and(|event| action_event(frame, &event))) {
                    Some(InterfaceActionLease(Arc::new(AtomicBool::new(true))))
                } else { None };
                current.action = lease.clone();
                current.turn = job.kind.into(); current.frame = None; current.failure = None; current.completion = None;
                lease.map(ActionTurn)
            };
            let deadline = Instant::now() + BUDGET;
            if job.kind == "start" {
                let mut created = Engine::new(&host).map_err(|e| e.message)?;
                created.set_deadline(BUDGET.as_millis() as u64);
                let core = scripts.text("interface-core.js").map_err(|e| e.to_string())?;
                created.evaluate(&core, "interface-core.js").map_err(|e| e.message)?;
                created.evaluate("ScriptWidgetInterfaceCore.installQuickJSInterface(globalThis)", "interface-boot.js").map_err(|e| e.message)?;
                let mut names: Vec<&str> = methods.iter().map(String::as_str).collect();
                names.sort_unstable();
                let names = json!(names).to_string();
                if created.call("__swInterfaceBoot", &[Some(&token), Some(&names)]).map_err(|e| e.message)?.as_deref() != Some("1") {
                    return Err("[interface:boot_denied]".into());
                }
                engine = Some(created);
            }
            let engine = engine.as_mut().ok_or("[interface:closed]")?;
            let remaining = deadline.saturating_duration_since(Instant::now()).as_millis() as u64;
            if remaining == 0 { return Err("[interface:timeout]".into()); }
            engine.set_deadline(remaining);
            if engine.call("__swInterfaceCommand", &[Some(&token), Some(job.kind), job.first.as_deref(), job.second.as_deref()]).map_err(|e| e.message)?.as_deref() != Some("1") {
                return Err("[interface:command_denied]".into());
            }
            loop {
                if closed.load(Ordering::Acquire) { return Err("[interface:closed]".into()); }
                if Instant::now() >= deadline { return Err("[interface:timeout]".into()); }
                engine.run_jobs(10_000).map_err(|e| e.message)?;
                {
                    let current = state.borrow();
                    if let Some(error) = &current.failure { return Err(error.clone()); }
                    if current.completion.is_some() { break; }
                }
                if let Ok((id, answer)) = replies.recv_timeout(Duration::from_millis(10)) {
                    if !state.borrow_mut().pending.remove(&id) { continue; }
                    check_owner()?;
                    engine.call("__swInterfaceCommand", &[Some(&token), Some("resolve"), Some(&id.to_string()), Some(&answer)]).map_err(|e| e.message)?;
                }
            }
            check_owner()?;
            let mut current = state.borrow_mut();
            if !current.pending.is_empty() { return Err("[interface:detached_rpc]".into()); }
            engine.set_deadline(0);
            let done = current.completion.take().ok_or("[interface:missing_completion]")?;
            let accepted = done["ok"].as_bool().unwrap_or(false);
            let detail = done["detail"].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
            if !accepted && job.kind != "dispatch" { return Err(detail.unwrap_or("[interface:transition_failed]".into())); }
            phase = match job.kind { "start" | "resume" => "ready", "pause" => "paused", _ => phase };
            current.turn.clear();
            Ok(InterfaceTurn { accepted, frame: current.frame.take(), error: detail })
        })();
        let outcome = match result {
            Ok(result) => result,
            Err(error) => { closed.store(true, Ordering::Release); InterfaceTurn::denied(&error) }
        };
        busy.store(false, Ordering::Release);
        let _ = job.done.send(outcome);
    }
    // Dropping the engine on this lane destroys all user callbacks and the realm.
    drop(engine);
}

#[cfg(test)]
mod rpc_error_tests {
    use super::public_rpc_error;
    #[test]
    fn only_known_rpc_codes_cross_the_native_boundary() {
        assert_eq!(public_rpc_error("[permission_denied] private text"), "[permission_denied]");
        assert_eq!(public_rpc_error("[storage:cancelled]"), "[interface:cancelled]");
        assert_eq!(public_rpc_error("[interface:user_action_required]"), "[interface:user_action_required]");
        assert_eq!(public_rpc_error("[unknown] /private/path"), "[interface:bridge_error]");
        assert_eq!(public_rpc_error("unstructured exception"), "[interface:bridge_error]");
    }
}
