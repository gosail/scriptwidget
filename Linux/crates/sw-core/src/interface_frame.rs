//! Validated data-only interface frames, shared by Linux native UI adapters.
use std::collections::HashSet;
use serde_json::Value;
use crate::json::{Object, ObjectExt, as_text};

#[derive(Debug, Clone)]
pub struct InterfaceNode {
    pub identity: String,
    pub tag: String,
    pub props: Object,
    pub events: Object,
    pub children: Vec<InterfaceNode>,
    pub literal: Option<String>,
}
impl InterfaceNode {
    pub fn text(&self) -> String {
        self.literal.clone().unwrap_or_else(|| self.children.iter().map(Self::text).collect())
    }
    pub fn handler(&self, kind: &str) -> Option<&str> { self.events.get(kind).and_then(Value::as_str) }
}
#[derive(Debug, Clone)]
pub struct InterfaceFrame {
    pub revision: u64,
    pub nodes: Vec<InterfaceNode>,
    pub ack_id: Option<String>,
    pub ack_sequence: u64,
}
fn error(code: &str) -> String { format!("[interface:{code}]") }

impl InterfaceFrame {
    pub fn decode(text: &str) -> Result<Self, String> {
        if text.len() > 512 * 1024 { return Err(error("tree_limit")); }
        let value: Value = serde_json::from_str(text).map_err(|_| error("invalid_frame"))?;
        let revision = value["revision"].as_u64().filter(|n| *n > 0).ok_or_else(|| error("invalid_frame"))?;
        let mut count = 0;
        let nodes = walk(value.get("tree").ok_or_else(|| error("invalid_frame"))?, "root", 0, &mut count)?;
        Ok(Self { revision, nodes, ack_id: value["inputAck"]["id"].as_str().map(str::to_owned),
            ack_sequence: value["inputAck"]["sequence"].as_u64().unwrap_or_default() })
    }
}

fn walk(value: &Value, parent: &str, depth: usize, count: &mut usize) -> Result<Vec<InterfaceNode>, String> {
    fn flatten<'a>(value: &'a Value, depth: usize, count: &mut usize, result: &mut Vec<(&'a Value, usize)>) -> Result<(), String> {
        *count += 1;
        if *count > 4096 || depth > 48 { return Err(error("tree_limit")); }
        match value {
            Value::Null => {}
            Value::Array(values) => for item in values { flatten(item, depth + 1, count, result)?; },
            _ => result.push((value, depth)),
        }
        Ok(())
    }
    let mut flat = Vec::new();
    flatten(value, depth, count, &mut flat)?;
    let mut keys = HashSet::new();
    let mut nodes = Vec::new();
    for (index, (item, depth)) in flat.into_iter().enumerate() {
        if let Some(text) = item.as_str() {
            nodes.push(InterfaceNode { identity: format!("{parent}/i:{index}:text"), tag: "#text".into(),
                props: Object::new(), events: Object::new(), children: vec![], literal: Some(text.into()) });
            continue;
        }
        let obj = item.as_object().ok_or_else(|| error("invalid_node"))?;
        let tag = obj.get("tag").and_then(Value::as_str).ok_or_else(|| error("invalid_tag"))?;
        if tag.is_empty() || tag.len() > 32 || !tag.as_bytes()[0].is_ascii_lowercase()
            || !tag.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            || ["webview","iframe","html","script","object","embed"].contains(&tag) {
            return Err(error("unsupported_tag"));
        }
        let props = obj.opt_object("props").ok_or_else(|| error("invalid_prop"))?;
        let events = obj.opt_object("events").ok_or_else(|| error("invalid_event"))?;
        if props.len() > 128 || events.iter().any(|(name, id)| {
            !["onClick","onChange","onInput","onSubmit"].contains(&name.as_str()) ||
            !id.as_str().is_some_and(|s| s.len() > 1 && s.starts_with('e') && s[1..].bytes().all(|b| b.is_ascii_digit()))
        }) { return Err(error("invalid_event")); }
        let key = if let Some(raw) = props.get("key") {
            let text = match raw {
                Value::String(s) => s.clone(),
                Value::Number(n) if n.as_f64().is_some_and(|v| v.is_finite() && v.fract() == 0. && v.abs() <= 9007199254740991.) => as_text(raw).unwrap_or_default(),
                _ => return Err(error("invalid_key")),
            };
            if text.encode_utf16().count() > 128 { return Err(error("invalid_key")); }
            format!("k:{text}")
        } else { format!("i:{index}") };
        if !keys.insert(key.clone()) { return Err(error("duplicate_key")); }
        let identity = format!("{parent}/{}:{key}:{tag}", key.encode_utf16().count());
        let children = walk(obj.get("children").ok_or_else(|| error("invalid_node"))?, &identity, depth + 1, count)?;
        nodes.push(InterfaceNode { identity, tag: tag.into(), props: props.clone(), events: events.clone(), children, literal: None });
    }
    Ok(nodes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn stable_keys_across_flattened_arrays_and_reject_duplicates() {
        let a = json!({"tag":"textfield","props":{"key":"a"},"events":{"onInput":"e1"},"children":[]});
        let b = json!({"tag":"text","props":{"key":"b"},"events":{},"children":["雪"]});
        let first = InterfaceFrame::decode(&json!({"revision":1,"tree":[a.clone(),[b.clone()]]}).to_string()).unwrap();
        let second = InterfaceFrame::decode(&json!({"revision":2,"tree":[null,[b,a.clone()]]}).to_string()).unwrap();
        assert_eq!(first.nodes[0].identity, second.nodes[1].identity);
        assert_eq!(first.nodes[1].identity, second.nodes[0].identity);
        assert!(InterfaceFrame::decode(&json!({"revision":3,"tree":[a.clone(),[a]]}).to_string()).is_err());
    }
    #[test]
    fn rejects_browser_and_oversized_frames() {
        assert!(InterfaceFrame::decode(r#"{"revision":1,"tree":{"tag":"webview","props":{},"events":{},"children":[]}}"#).is_err());
        assert!(InterfaceFrame::decode(&json!({"revision":1,"tree":"雪".repeat(180000)}).to_string()).is_err());
    }
}
