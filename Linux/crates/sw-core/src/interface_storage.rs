//! Translate the interface storage contract into the existing Widget storage.
use serde_json::{Value, json};
use crate::api::StorageModule;
use crate::executor::ExecutionRequest;
use crate::json::Object;

pub const INTERFACE_STORAGE_METHODS: &[&str] = &[
    "storage.getString", "storage.setString", "storage.getJSON", "storage.setJSON",
    "storage.compareAndSetString", "storage.compareAndSetJSON", "storage.remove", "storage.keys", "storage.clear",
];

pub fn invoke_interface_storage(storage: &StorageModule, request: &ExecutionRequest<'_>, method: &str, arguments: Value, owner_is_current: impl FnOnce() -> bool) -> Result<Value, String> {
    let invalid = || "[interface:invalid_arguments]".to_owned();
    let args = arguments.as_array().ok_or_else(invalid)?;
    let name = method.strip_prefix("storage.").ok_or_else(invalid)?;
    let length = match name {
        "getString" | "getJSON" | "remove" => 1,
        "setString" | "setJSON" => 2,
        "compareAndSetString" | "compareAndSetJSON" => 3,
        "keys" | "clear" => 0,
        _ => return Err("[interface:bridge_denied]".into()),
    };
    if args.len() != length { return Err(invalid()); }
    let mut payload = Object::new();
    if length > 0 {
        let key = args[0].as_str().ok_or_else(invalid)?;
        if key.is_empty() || key.len() > 256 { return Err("[interface:invalid_key]".into()); }
        payload.insert("key".into(), json!(key));
    }
    let kind = if name.ends_with("JSON") { "j" } else { "s" };
    let value = |index: usize| -> Result<String, String> {
        if kind == "j" {
            args[index].as_object().map(|_| args[index].to_string()).ok_or_else(invalid)
        } else { args[index].as_str().map(str::to_owned).ok_or_else(invalid) }
    };
    let operation = match name {
        "getString" | "getJSON" => "get",
        "setString" | "setJSON" => {
            payload.insert("t".into(), json!(kind)); payload.insert("v".into(), json!(value(1)?)); "set"
        }
        "compareAndSetString" | "compareAndSetJSON" => {
            payload.insert("t".into(), json!(kind)); payload.insert("expected".into(), json!(value(1)?));
            payload.insert("v".into(), json!(value(2)?)); "cas"
        }
        _ => name,
    };
    let text = serde_json::to_string(&payload).map_err(|_| invalid())?;
    let result = storage.call_guarded(request, &format!("storage.{operation}"), Some(&text), owner_is_current)?.unwrap_or("null".into());
    let decoded: Value = serde_json::from_str(&result).map_err(|_| invalid())?;
    if operation != "get" { return Ok(decoded); }
    let stored = if decoded["t"].as_str() == Some(kind) { decoded["v"].as_str() } else { None };
    if kind == "j" {
        match stored { Some(text) => serde_json::from_str(text).map_err(|_| invalid()), None => Ok(json!({})) }
    } else { Ok(json!(stored.unwrap_or_default())) }
}
