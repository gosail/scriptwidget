//! Real QuickJS integration tests; build Linux shared JS assets before running.
use std::path::PathBuf;
use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use std::time::Duration;
use serde_json::{Value, json};
use sw_core::{InterfaceRpc, NativeInterfaceExecutor, InterfaceTurn, RpcCompletion, MemoryPackageFiles, PackageCompiler, SharedScripts};

struct Rpc;
impl InterfaceRpc for Rpc {
    fn methods(&self) -> Vec<String> { vec!["storage.getString".into()] }
    fn invoke(&self, method: &str, args: Value, cancelled: Arc<AtomicBool>, done: RpcCompletion) {
        assert_eq!(method, "storage.getString");
        assert_eq!(args, json!(["count"]));
        assert!(!cancelled.load(Ordering::Acquire));
        done(Ok(json!("saved")));
    }
}

fn await_turn(rx: std::sync::mpsc::Receiver<InterfaceTurn>) -> InterfaceTurn {
    rx.recv_timeout(Duration::from_secs(8)).expect("native turn completion")
}

#[test]
fn persistent_babel_jsx_state_pause_and_owner_revocation() {
    let scripts = Arc::new(SharedScripts::new(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../assets/scriptwidget")).expect("shared scripts"));
    let compiler = PackageCompiler::new(scripts.clone()).expect("compiler");
    let files = MemoryPackageFiles::new([
        ("widget.json".into(), r#"{"entry":"main.jsx","formatVersion":2,"id":"com.example.interface","name":"Test","permissions":["storage"],"networkDomains":[],"plugins":[],"runtimeVersion":"1.0","supportedFamilies":["systemSmall"],"version":"1.0.0","interface":{"entry":"app.jsx"}}"#.into()),
        ("main.jsx".into(), "$render(<text>Widget</text>);".into()),
        ("app.jsx".into(), r#"let n=0; const saved=await $storage.getString("count"); const draw=()=>$render(<button onClick={()=>{n++;draw()}}>{saved}:{n}</button>);draw();"#.into()),
    ], []);
    let prepared = compiler.prepare_interface(&files).expect("prepare interface");
    let owner = Arc::new(AtomicBool::new(true));
    let current = owner.clone();
    let executor = NativeInterfaceExecutor::new(scripts, Arc::new(move || current.load(Ordering::Acquire)), Arc::new(Rpc)).expect("executor");
    let started = await_turn(executor.start(Value::Object(prepared), json!({})));
    assert!(started.accepted, "{:?}", started.error);
    let frame: Value = serde_json::from_str(&started.frame.unwrap()).unwrap();
    let click = json!({"revision":frame["revision"],"kind":"onClick","id":frame["tree"]["events"]["onClick"]});
    let first = await_turn(executor.dispatch(click.clone()));
    assert!(first.accepted, "{:?}", first.error);
    let frame: Value = serde_json::from_str(&first.frame.unwrap()).unwrap();
    assert_eq!(frame["tree"]["children"][2], "1");
    assert!(await_turn(executor.pause()).accepted);
    assert!(!await_turn(executor.dispatch(click.clone())).accepted);
    assert!(await_turn(executor.resume()).accepted);
    let second = await_turn(executor.dispatch(click.clone()));
    assert!(second.accepted, "{:?}", second.error);
    let frame: Value = serde_json::from_str(&second.frame.unwrap()).unwrap();
    assert_eq!(frame["tree"]["children"][2], "2");
    owner.store(false, Ordering::Release);
    assert!(!await_turn(executor.dispatch(click)).accepted);
}

#[test]
fn isolated_preview_has_no_native_authority() {
    let scripts = Arc::new(SharedScripts::new(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../assets/scriptwidget")).expect("shared scripts"));
    let executor = NativeInterfaceExecutor::new(scripts, Arc::new(|| true), Arc::new(sw_core::interface::IsolatedInterfaceRpc)).expect("executor");
    let prepared = json!({"ok":true,"interface":{"entry":"app.jsx"},"manifest":{"permissions":["network","calendarWrite","contacts"]},"code":r#"async function $main(){let denied=0;for(const f of [()=>$storage.setString("a","b"),()=>fetch("https://example.com"),()=>$calendar.delete({id:"x"}),()=>$contacts.selected()]){try{await f()}catch(e){denied++}};$render(String(denied))}"#});
    let started = await_turn(executor.start(prepared, json!({})));
    assert!(started.accepted, "{:?}", started.error);
    let frame: Value = serde_json::from_str(&started.frame.unwrap()).unwrap();
    assert_eq!(frame["tree"], "2");
}

#[test]
fn native_action_lease_is_bound_to_validated_click_and_revoked_at_turn_end() {
    use std::sync::Mutex;
    use sw_core::interface::InterfaceActionLease;
    #[derive(Default)]
    struct LeaseRpc(Mutex<Vec<Option<InterfaceActionLease>>>);
    impl InterfaceRpc for LeaseRpc {
        fn methods(&self) -> Vec<String> { vec!["storage.getString".into()] }
        fn invoke(&self, _: &str, _: Value, _: Arc<AtomicBool>, _: RpcCompletion) { panic!("missing turn context"); }
        fn invoke_with_action(&self, _: &str, _: Value, _: Arc<AtomicBool>, action: Option<InterfaceActionLease>, done: RpcCompletion) {
            assert!(action.as_ref().is_none_or(InterfaceActionLease::is_active));
            self.0.lock().unwrap().push(action);
            done(Ok(json!("ok")));
        }
    }
    let scripts = Arc::new(SharedScripts::new(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../assets/scriptwidget")).unwrap());
    let rpc = Arc::new(LeaseRpc::default());
    let executor = NativeInterfaceExecutor::new(scripts, Arc::new(|| true), rpc.clone()).unwrap();
    let started = await_turn(executor.start(json!({"ok":true,"interface":{"entry":"app.jsx"},"code":r#"async function $main(){await $storage.getString("k");$render($element.createElement("button",{onClick:async()=>{await $storage.getString("k")}},[]))}"#}), json!({})));
    assert!(started.accepted, "{:?}", started.error);
    let frame: Value = serde_json::from_str(&started.frame.unwrap()).unwrap();
    let event = json!({"revision":frame["revision"],"id":frame["tree"]["events"]["onClick"],"kind":"onClick"});
    assert!(!await_turn(executor.dispatch(json!({"revision":frame["revision"],"id":"e999999","kind":"onClick"}))).accepted);
    assert!(await_turn(executor.dispatch(event)).accepted);
    let leases = rpc.0.lock().unwrap();
    assert_eq!(leases.len(), 2);
    assert!(leases[0].is_none());
    assert!(!leases[1].as_ref().unwrap().is_active());
}
