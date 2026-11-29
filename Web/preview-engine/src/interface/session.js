// Persistent interface realm adapter. This is not a security sandbox: only
// run within an isolated realm, with a separately authorized host adapter.
import { normalizeRoute } from "./contract.js";

export function createInterfaceSession({ route, publish, invoke, methods = [], onError = () => {} }) {
  if (typeof publish !== "function" || typeof invoke !== "function") throw new TypeError("Missing host adapter");
  const allowed = new Set(methods);
  const lifecycle = new Map();
  const nodes = new WeakSet();
  let handlers = new Map(), revision = 0, closed = false, active = true, queue = Promise.resolve();
  const initial = normalizeRoute(route?.path, route?.params);
  const fail = code => { throw new Error(`[interface:${code}]`); };
  const requireOpen = () => { if (closed) fail("closed"); };
  function createElement(tag, props, children) {
    requireOpen();
    if (typeof tag === "function") return tag({...props, children});
    if (typeof tag !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(tag)) fail("invalid_tag");
    const node = Object.freeze({tag, props: {...props}, children: children ?? []});
    nodes.add(node);
    return node;
  }
  function render(root) {
    requireOpen();
    const nextHandlers = new Map();
    let count = 0;
    const nextRevision = revision + 1;
    function visit(value, depth) {
      if (++count > 4096 || depth > 48) fail("tree_limit");
      if (value === null || value === undefined || typeof value === "boolean") return null;
      if (typeof value === "string" || typeof value === "number" && Number.isFinite(value)) return String(value);
      if (Array.isArray(value)) return value.map(x => visit(x, depth + 1));
      if (!nodes.has(value)) fail("invalid_node");
      const props = Object.create(null), events = Object.create(null);
      for (const [key, item] of Object.entries(value.props)) {
        if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key) || ["constructor","prototype"].includes(key)) fail("invalid_prop");
        if (item === undefined) continue;
        if (["onClick","onChange","onInput","onSubmit"].includes(key)) {
          if (typeof item !== "function") fail("invalid_handler");
          const id = `${nextRevision}:${nextHandlers.size}`;
          nextHandlers.set(id, {kind:key, fn:item});
          events[key] = id;
        } else {
          if (/^on/i.test(key) || typeof item === "function") fail("invalid_prop");
          props[key] = copyJSON(item);
        }
      }
      return {tag:value.tag, props, events, children:visit(value.children, depth+1)};
    }
    const tree = visit(root, 0);
    if (JSON.stringify(tree).length > 512 * 1024) fail("tree_limit");
    // Publish a data-only snapshot; callbacks stay in this realm.
    const snapshot = {revision:nextRevision, tree};
    const previous = handlers, previousRevision = revision;
    handlers = nextHandlers; revision = nextRevision;
    try { publish(snapshot); }
    catch (e) { if (!closed && revision === nextRevision) { handlers=previous; revision=previousRevision; } throw e; }
    return revision;
  }
  function enqueue(fn) {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  }
  function dispatch(event) {
    if (closed || !active || event?.revision !== revision || typeof event.id !== "string") return Promise.resolve(false);
    return enqueue(async () => {
      if (closed || !active || event.revision !== revision) return false;
      const handler = handlers.get(event.id);
      if (!handler || handler.kind !== event.kind) return false;
      try { await handler.fn(copyJSON(event.value ?? null)); return !closed; }
      catch (error) { if (!closed) onError(error); return false; }
    });
  }
  function on(event, fn) {
    requireOpen();
    if (!["pause","resume","close"].includes(event) || typeof fn !== "function") fail("invalid_lifecycle");
    if (!lifecycle.has(event)) lifecycle.set(event, new Set());
    const listeners = lifecycle.get(event);
    if (listeners.size >= 32) fail("listener_limit");
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  function emit(event) {
    for (const fn of [...(lifecycle.get(event) ?? [])]) {
      try { Promise.resolve(fn()).catch(error => { if (!closed) onError(error); }); }
      catch (error) { if (!closed) onError(error); }
    }
  }
  async function request(method, args = null) {
    requireOpen();
    if (!active || typeof method !== "string" || !allowed.has(method)) fail("bridge_denied");
    const data = copyJSON(args);
    // The host adapter independently validates owner, grants, session, and method.
    const result = await invoke(method, data);
    requireOpen();
    return copyJSON(result ?? null);
  }
  function pause() { if (!closed && active) { active=false; emit("pause"); } }
  function resume() { if (!closed && !active) { active=true; emit("resume"); } }
  function close() {
    if (closed) return;
    closed=true; active=false; handlers.clear();
    emit("close"); lifecycle.clear(); allowed.clear();
  }
  const $ui = Object.freeze({getParams:()=>initial.params, getPath:()=>initial.path, on, request});
  return Object.freeze({globals:Object.freeze({$element:Object.freeze({createElement}),$render:render,$ui}),dispatch,pause,resume,close});
}

export function copyJSON(value) {
  let count=0;
  const seen=new Set();
  function copy(v,depth) {
    if (++count>4096 || depth>24) throw new Error("[interface:payload_limit]");
    if (v===null || typeof v==="boolean" || typeof v==="number" && Number.isFinite(v)) return v;
    if(typeof v==="string"){if(v.length>262144)throw new Error("[interface:payload_limit]");return v}
    if(!v || typeof v!=="object" || seen.has(v)) throw new Error("[interface:invalid_payload]");
    seen.add(v);
    let out;
    if(Array.isArray(v)) out=v.map(x=>copy(x,depth+1));
    else {
      if(![Object.prototype,null].includes(Object.getPrototypeOf(v))) throw new Error("[interface:invalid_payload]");
      out=Object.create(null);
      for(const key of Object.keys(v)){
        if(["__proto__","constructor","prototype"].includes(key))throw new Error("[interface:invalid_payload]");
        const desc=Object.getOwnPropertyDescriptor(v,key);
        if(!desc || !("value" in desc))throw new Error("[interface:invalid_payload]");
        out[key]=copy(desc.value,depth+1);
      }
    }
    seen.delete(v);return out;
  }
  const result=copy(value,0);
  if(JSON.stringify(result).length>512*1024)throw new Error("[interface:payload_limit]");
  return result;
}
