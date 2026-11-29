// Persistent interface realm adapter. This is not a security sandbox: only
// run within an isolated realm, with a separately authorized host adapter.
import { normalizeRoute } from "./contract.js";

export function createInterfaceSession({ route, publish, invoke, methods = [], onError = () => {} }) {
  if (typeof publish !== "function" || typeof invoke !== "function") throw new TypeError("Missing host adapter");
  const allowed = new Set(methods);
  const lifecycle = new Map();
  const nodes = new WeakSet();
  const pendingRequests = new Set();
  let inputAck=null;
  let handlers = new Map(), identities = new Map(), revision = 0, serial = 0, epoch = 0, pending = 0, closed = false, active = true, queue = Promise.resolve();
  let currentRoute=normalizeRoute(route?.path,route?.params);
  const history=[];
  const localMethods=["ui.navigate","ui.open","ui.back","ui.getContext"];
  const fail = code => { throw new Error(`[interface:${code}]`); };
  const requireOpen = () => { if (closed) fail("closed"); };
  function createElement(tag, props, children) {
    requireOpen();
    if (tag === "Fragment") return children ?? [];
    if (typeof tag === "function") return tag({...props, children});
    if (typeof tag !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(tag)) fail("invalid_tag");
    const node = Object.freeze({tag, props: {...props}, children: children ?? []});
    nodes.add(node);
    return node;
  }
  function render(root) {
    requireOpen();
    if (!active) fail("paused");
    const nextHandlers = new Map(), nextIdentities = new Map();
    let count = 0;
    const nextRevision = revision + 1;
    // The DOM renderer flattens nested arrays and ignores empty children.
    // Share a sibling identity space across those same array boundaries;
    // a Fragment or conditional null must not remount a surviving keyed node.
    function visit(value, depth, parentPath, siblings) {
      if (++count > 4096 || depth > 48) fail("tree_limit");
      if (value === null || value === undefined || typeof value === "boolean") return null;
      if (Array.isArray(value)) return value.map(x => visit(x,depth+1,parentPath,siblings));
      const index=siblings.index++;
      if (typeof value === "string" || typeof value === "number" && Number.isFinite(value)) return String(value);
      if (!nodes.has(value)) fail("invalid_node");
      const key=value.props.key;
      if(key!==undefined&&(typeof key!=="string"&&!Number.isSafeInteger(key)||String(key).length>128))fail("invalid_key");
      const part=JSON.stringify(key===undefined?["index",index]:["key",String(key)]);
      if(siblings.keys.has(part))fail("duplicate_key");siblings.keys.add(part);
      const path=parentPath+"/"+part;
      const props = Object.create(null), events = Object.create(null);
      for (const [key, item] of Object.entries(value.props)) {
        if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key) || ["constructor","prototype"].includes(key)) fail("invalid_prop");
        if (item === undefined) continue;
        if (["onClick","onChange","onInput","onSubmit","onMessage"].includes(key)) {
          if (typeof item !== "function") fail("invalid_handler");
          const identity=JSON.stringify([path,value.tag,value.props.key??null,value.tag==="webview"?[value.props.html??null,value.props.src??null]:null,key]);
          const existing=identities.get(identity);
          const id=existing?.id ?? "e"+(++serial);
          const first=existing?.first ?? nextRevision;
          nextIdentities.set(identity,{id,first});
          nextHandlers.set(id, {kind:key, fn:item, first});
          events[key] = id;
        } else {
          if (/^on/i.test(key) || typeof item === "function") fail("invalid_prop");
          props[key] = copyJSON(item);
        }
      }
      return {tag:value.tag, props, events, children:visit(value.children, depth+1, path+'/'+value.tag,{index:0,keys:new Set()})};
    }
    const tree = visit(root, 0, 'root',{index:0,keys:new Set()});
    if (JSON.stringify(tree).length > 512 * 1024) fail("tree_limit");
    // Publish a data-only snapshot; callbacks stay in this realm.
    const snapshot = {revision:nextRevision, tree, ...(inputAck?{inputAck}:{})};
    const previous = handlers, previousIdentities = identities, previousRevision = revision;
    handlers = nextHandlers; identities=nextIdentities; revision = nextRevision;
    try { publish(snapshot); }
    catch (e) { if (!closed && revision === nextRevision) { handlers=previous; identities=previousIdentities; revision=previousRevision; } throw e; }
    return revision;
  }
  function enqueue(fn) {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  }
  function dispatch(event) {
    // Accept queued events only for the same continuously mounted identity.
    // A removed/replaced target receives a new token and cannot be replayed.
    if (closed || !active || pending >= 64 || !Number.isSafeInteger(event?.revision) || event.revision > revision || typeof event.id !== "string") return Promise.resolve(false);
    const generation=epoch, handler=handlers.get(event.id);
    if(!handler || event.revision<handler.first || handler.kind!==event.kind)return Promise.resolve(false);
    let value;try{value=copyJSON(event.value ?? null)}catch{return Promise.resolve(false)}
    pending++;
    return enqueue(async () => {
      if(closed || !active || generation!==epoch)return false;
      const current=handlers.get(event.id);
      if(!current || event.revision<current.first || current.kind!==event.kind)return false;
      inputAck=Number.isSafeInteger(event.inputSequence)&&event.inputSequence>0?{id:event.id,sequence:event.inputSequence}:null;
      try {await current.fn(value);return !closed && active && generation===epoch;}
      catch(error){if(!closed && active && generation===epoch)onError(error);return false;}
      finally {inputAck=null}
    }).finally(()=>pending--);
  }
  function on(event, fn) {
    requireOpen();
    if (!["pause","resume","close","navigate"].includes(event) || typeof fn !== "function") fail("invalid_lifecycle");
    if (!lifecycle.has(event)) lifecycle.set(event, new Set());
    const listeners = lifecycle.get(event);
    if (listeners.size >= 32) fail("listener_limit");
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  function emit(event, value) {
    const results=[];
    for(const fn of [...(lifecycle.get(event)??[])]){
      try{results.push(Promise.resolve(fn(value)).catch(error=>{if(!closed)onError(error)}))}
      catch(error){if(!closed)onError(error)}
    }
    return Promise.allSettled(results);
  }
  async function request(method, args = null) {
    requireOpen();
    if (!active || typeof method !== "string" || !allowed.has(method)) fail("bridge_denied");
    const data = copyJSON(args);
    // The host adapter independently validates owner, grants, session, and method.
    if(pendingRequests.size>=16)fail("bridge_busy");
    const generation=epoch;
    let rejectCancellation;
    const cancellation=new Promise((_,reject)=>{rejectCancellation=reject});
    const request={cancel:()=>rejectCancellation(new Error("[interface:cancelled]"))};
    pendingRequests.add(request);
    try {
      // Race cancellation independently of the host: a stuck or non-cooperative
      // adapter cannot retain a request slot or deliver a late result.
      const work=new Promise((resolve,reject)=>{try{resolve(invoke(method,data))}catch(error){reject(error)}});
      const result=await Promise.race([work,cancellation]);
      requireOpen();
      if(!active || generation!==epoch || !allowed.has(method))fail("bridge_stale");
      return copyJSON(result ?? null);
    } finally {pendingRequests.delete(request)}
  }
  function cancelRequests(){
    for(const request of pendingRequests)request.cancel();
    pendingRequests.clear();
  }
  function pause() { if (!closed && active) { active=false; epoch++; cancelRequests(); emit("pause"); } }
  function resume() { if (!closed && !active) { active=true; emit("resume"); } }
  let closing=null;
  function close() {
    if (closed) return closing;
    closed=true; active=false; epoch++; cancelRequests(); handlers.clear(); identities.clear();
    closing=emit("close"); lifecycle.clear(); allowed.clear();
    return closing;
  }
  async function navigate(path,params){
    requireOpen();if(!active)fail("paused");
    if(history.length>=64)fail("navigation_limit");
    const next=normalizeRoute(path,params);
    history.push(currentRoute);currentRoute=next;
    await emit("navigate",currentRoute);return true;
  }
  async function back(){
    requireOpen();if(!active)fail("paused");
    if(!history.length)return false;
    currentRoute=history.pop();await emit("navigate",currentRoute);return true;
  }
  const $ui = Object.freeze({getParams:()=>currentRoute.params, getPath:()=>currentRoute.path, on, request,
    isAvailable:(method)=>!closed&&active&&(method===undefined||localMethods.includes(method)||allowed.has(method)),
    capabilities:()=>Object.freeze(closed||!active?[]:[...new Set([...localMethods,...allowed])]),
    close:()=>request("ui.close"),
    reloadWidget:()=>request("ui.reloadWidget"),
    navigate, back, open:navigate,
    url:(path,params)=>request("ui.url",normalizeRoute(path,params)),
    getContext:async()=>Object.freeze({path:currentRoute.path,params:currentRoute.params,canGoBack:history.length>0})
  });
  // The bundled Babel preset targets ScriptWidget.createElement with variadic children.
  const ScriptWidget=Object.freeze({Fragment:"Fragment",createElement:(tag,props,...children)=>createElement(tag,props,children)});
  return Object.freeze({globals:Object.freeze({ScriptWidget,$element:Object.freeze({createElement}),$render:render,$ui}),dispatch,pause,resume,close});
}

export function copyJSON(value) {
  let count=0, bytes=0;
  const seen=new Set();
  function charge(text){
    // Count UTF-8 bytes of the JSON representation without allocating a
    // second potentially huge byte array. Reject during traversal.
    for(const character of text){
      const code=character.codePointAt(0);
      bytes+=code<=0x7f?1:code<=0x7ff?2:code<=0xffff?3:4;
      if(bytes>512*1024)throw new Error("[interface:payload_limit]");
    }
  }
  function copy(v,depth) {
    if (++count>4096 || depth>24) throw new Error("[interface:payload_limit]");
    if (v===null || typeof v==="boolean" || typeof v==="number" && Number.isFinite(v)){charge(JSON.stringify(v));return v}
    if(typeof v==="string"){if(v.length>262144)throw new Error("[interface:payload_limit]");charge(JSON.stringify(v));return v}
    if(!v || typeof v!=="object" || seen.has(v)) throw new Error("[interface:invalid_payload]");
    seen.add(v);
    let out;
    charge("[]");
    if(Array.isArray(v)){
      if(v.length>4096 || Object.keys(v).length!==v.length)throw new Error("[interface:invalid_payload]");
      out=[];
      for(let i=0;i<v.length;i++){
        const desc=Object.getOwnPropertyDescriptor(v,String(i));
        if(!desc || !("value" in desc))throw new Error("[interface:invalid_payload]");
        if(i)charge(",");
        out.push(copy(desc.value,depth+1));
      }
    }else {
      if(![Object.prototype,null].includes(Object.getPrototypeOf(v))) throw new Error("[interface:invalid_payload]");
      out=Object.create(null);
      let first=true;
      for(const key of Object.keys(v)){
        if(["__proto__","constructor","prototype"].includes(key))throw new Error("[interface:invalid_payload]");
        if(!first)charge(",");first=false;
        charge(JSON.stringify(key));charge(":");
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
