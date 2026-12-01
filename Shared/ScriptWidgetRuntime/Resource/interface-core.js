// Generated; do not edit. Native JSX session core.
(function(){
/// In-memory package file system. Paths follow
/// ScriptWidgetPackage.resolvedPackageURL: relative, standardized, and never
/// outside the package root. Content is preloaded because $import and $file
/// are synchronous in the native runtime.
function normalizePackagePath(relativePath) {
  if (typeof relativePath !== "string" || relativePath === "" || relativePath.startsWith("/")) return null;
  if (relativePath.includes("\\") || relativePath.includes("\0")) return null;
  const parts = [];
  for (const part of relativePath.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.length === 0 ? null : parts.join("/");
}

function createPackageFileSystem(files) {
  const entries = new Map();
  for (const [name, content] of Object.entries(files ?? {})) {
    const normalized = normalizePackagePath(name);
    if (normalized !== null && (typeof content === "string" || content instanceof Uint8Array)) entries.set(normalized, content);
  }
  return {
    read(relativePath) {
      const normalized = normalizePackagePath(relativePath);
      const value = normalized === null ? null : entries.get(normalized);
      return typeof value === "string" ? value : null;
    },
    paths() { return [...entries.keys()].sort(); },
  };
}

// Shared interface contract. Pure data only: native adapters must supply trusted
// installation identity and revalidate permissions, files and session at dispatch.
// Not registered in production runtimes until all manifest readers are updated.
function validateInterface(config, paths) {
  if (config === undefined) return null;
  if (!config || typeof config !== "object" || Array.isArray(config) || ![Object.prototype,null].includes(Object.getPrototypeOf(config))) throw new Error("[invalid_interface] Expected an interface object.");
  if (Object.keys(config).some(k => k !== "entry" && k !== "presentation") || config.entry !== "app.jsx") throw new Error("[invalid_interface] The only interface entry is app.jsx.");
  const presentation = config.presentation === undefined ? "auto" : config.presentation;
  if (!["auto","fullscreen","window"].includes(presentation)) throw new Error("[invalid_interface] Invalid presentation.");
  if (!Array.isArray(paths) || !paths.includes("app.jsx") || paths.filter(p => typeof p === "string" && p.toLowerCase() === "app.jsx").length !== 1) throw new Error("[invalid_interface] Missing or ambiguous app.jsx.");
  return Object.freeze({entry:"app.jsx",presentation});
}

function normalizeRoute(path="/",params={}) {
  if (typeof path !== "string" || path.length > 256 || !/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(path)) throw new Error("[invalid_route] Invalid page path.");
  if (!params || typeof params !== "object" || Array.isArray(params) || ![Object.prototype,null].includes(Object.getPrototypeOf(params))) throw new Error("[invalid_route] Expected a parameter object.");
  const entries=Object.entries(params);
  if (entries.length>24) throw new Error("[invalid_route] Too many parameters.");
  const clean=Object.create(null);
  for (const [key,value] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key) || ["constructor","prototype"].includes(key)) throw new Error("[invalid_route] Invalid parameter name.");
    if (!(value===null || typeof value==="boolean" || typeof value==="number" && Number.isFinite(value) || typeof value==="string" && value.length<=1024)) throw new Error("[invalid_route] Invalid parameter value.");
    clean[key]=value;
  }
  const json=JSON.stringify(clean);
  if (encodeURIComponent(json).length>4096) throw new Error("[invalid_route] Parameters too large.");
  return Object.freeze({path,params:Object.freeze(clean)});
}

function interfaceURL(owner,path="/",params={}) {
  const route=normalizeRoute(path,params);
  return "scriptwidget://interface?owner="+encodeURIComponent(validOwner(owner))+"&path="+encodeURIComponent(route.path)+"&params="+encodeURIComponent(JSON.stringify(route.params));
}

function parseInterfaceURL(url) {
  if(typeof url!=="string" || url.length>8192 || !url.startsWith("scriptwidget://interface?")) throw new Error("[invalid_route] Invalid interface URL.");
  const fields=Object.create(null);
  for(const part of url.slice("scriptwidget://interface?".length).split("&")){
    const i=part.indexOf("=");
    const key=part.slice(0,i);
    if(i<1 || !["owner","path","params"].includes(key) || Object.hasOwn(fields,key)) throw new Error("[invalid_route] Unknown or duplicate field.");
    fields[key]=decodeURIComponent(part.slice(i+1));
  }
  if(Object.keys(fields).length!==3) throw new Error("[invalid_route] Missing field.");
  const owner=validOwner(fields.owner);
  const route=normalizeRoute(fields.path,JSON.parse(fields.params));
  return Object.freeze({owner,...route});
}

function resolveWidgetTap({owner,interfaceConfig,explicitAction=null}) {
  // Existing hit testing/dispatch stays authoritative: even an action that fails
  // must not fall through into launching an unrelated interface.
  if (explicitAction !== null && explicitAction !== undefined) return Object.freeze({kind:"existingAction",action:explicitAction});
  if (interfaceConfig == null) return Object.freeze({kind:"legacy"});
  return Object.freeze({kind:"interface",url:interfaceURL(owner)});
}

function validOwner(owner) {
  if (typeof owner !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(owner)) throw new Error("[invalid_route] Invalid installation identity.");
  return owner;
}

// Shared exact UTF-8 budget, including JSON escaping and astral characters.
// No TextEncoder dependency: this module runs in JavaScriptCore and QuickJS.
function boundedUTF8Length(text,limit,code="payload_limit"){
  if(typeof text!=="string")throw Error("[interface:invalid_payload]");
  let bytes=0;
  for(const character of text){
    const cp=character.codePointAt(0);
    bytes+=cp<=0x7f?1:cp<=0x7ff?2:cp<=0xffff?3:4;
    if(bytes>limit)throw Error("[interface:"+code+"]");
  }
  return bytes;
}

function copyJSON(value) {
  let count=0, bytes=0;
  const seen=new Set();
  function charge(text){
    // Count UTF-8 bytes of the JSON representation without allocating a
    // second potentially huge byte array. Reject during traversal.
    bytes+=boundedUTF8Length(text,512*1024-bytes);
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
  boundedUTF8Length(JSON.stringify(result),512*1024);
  return result;
}

// Persistent interface realm adapter. This is not a security sandbox: only
// run within an isolated realm, with a separately authorized host adapter.

function createInterfaceSession({ route, publish, invoke, methods = [], localCapabilities = [], onError = () => {} }) {
  if (typeof publish !== "function" || typeof invoke !== "function") throw new TypeError("Missing host adapter");
  const allowed = new Set(methods);
  const lifecycle = new Map();
  const nodes = new WeakSet();
  const pendingRequests = new Set();
  let inputAck=null, userAction=false, lifecyclePending=0;
  // Sensitive system operations require a real, currently dispatched native
  // activation, even if a method happens to be in the package capability set.
  // The native host independently enforces the same boundary.
  const actionMethods=new Set(["calendar.create","calendar.update","calendar.delete","calendar.requestAuthorization","reminders.create","reminders.update","reminders.setCompleted","reminders.delete","reminders.requestAuthorization","notifications.schedule","notifications.cancel"]);
  let handlers = new Map(), identities = new Map(), revision = 0, serial = 0, epoch = 0, pending = 0, closed = false, active = true, queue = Promise.resolve();
  let currentRoute=normalizeRoute(route?.path,route?.params);
  const history=[];
  const localMethods=["ui.navigate","ui.open","ui.back","ui.getContext",...localCapabilities];
  const fail = code => { throw new Error(`[interface:${code}]`); };
  const requireOpen = () => { if (closed) fail("closed"); };
  function plotData(type,data){
    if(!["bar","line","pie"].includes(type)||!Array.isArray(data)||data.length<1||data.length>128)fail("invalid_component");
    const labels=new Set();let sum=0;
    const points=data.map(item=>{
      if(!item||typeof item.label!=="string"||!item.label||item.label.length>128||labels.has(item.label)||
         typeof item.value!=="number"||!Number.isFinite(item.value)||Math.abs(item.value)>1e12||(type==="pie"&&item.value<0))fail("invalid_component");
      labels.add(item.label);sum+=item.value;return {label:item.label,value:item.value};
    });
    if(type==="pie"&&sum<=0)fail("invalid_component");
    return points;
  }
  function registerNode(tag, props, children) {
    const node=Object.freeze({tag,props:{...props},children:children??[]});nodes.add(node);return node;
  }
  function createElement(tag, props, children) {
    requireOpen();
    if (tag === "Fragment") return children ?? [];
    if (typeof tag === "function") return tag({...props, children});
    if (typeof tag !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(tag)) fail("invalid_tag");
    if (["webview","iframe","html","script","object","embed","chartplot"].includes(tag)) fail("unsupported_tag");
    if(tag==="gauge"||tag==="ring"){
      const p=props??{};
      const number=(raw,fallback,min,max)=>{
        if(raw===undefined)return fallback;
        const n=typeof raw==="number"||typeof raw==="string"&&/^-?\d+(?:\.\d+)?$/.test(raw)?Number(raw):NaN;
        if(!Number.isFinite(n)||n<min||n>max)fail("invalid_component");
        return n;
      };
      const value=number(p.value,tag==="gauge"?.6:0,0,1);
      const label=raw=>{
        if(raw===undefined||raw===null)return "";
        if(!["string","number"].includes(typeof raw)||String(raw).length>128)fail("invalid_component");
        return String(raw);
      };
      const color=raw=>{
        if(raw===undefined)return undefined;
        if(typeof raw!=="string"||!/^#[0-9a-fA-F]{6}$/.test(raw))fail("invalid_component");
        return raw;
      };
      if(tag==="gauge"&&p.style!==undefined&&!["linear","circular","automatic"].includes(p.style))fail("invalid_component");
      const circular=tag==="ring"||p.style!=="linear";
      const frame=typeof p.frame==="number"||typeof p.frame==="string"&&/^\d+(?:\.\d+)?$/.test(p.frame)?number(p.frame,72,24,320):72;
      const thickness=number(p.thickness,Math.min(8,frame/4),1,frame/2);
      const meterProps={key:"meter",value,presentation:circular?"ring":"linear",diameter:frame,thickness,
        accessibilityLabel:label(p.accessibilityLabel)||label(p.text)||label(p.title)||Math.round(value*100)+"%"};
      for(const name of ["color","trackColor"]){const v=color(p[name]);if(v!==undefined)meterProps[name]=v;}
      const meter=createElement("progress",meterProps,[]);
      const base={key:p.key,disabled:p.disabled,frame:p.frame,padding:p.padding};
      for(const key of Object.keys(base))if(base[key]===undefined)delete base[key];
      if(tag==="ring")return createElement("vstack",base,[meter]);
      const title=label(p.text??p.title),current=label(p.current??p.label)||Math.round(value*100)+"%";
      const min=label(p.min),max=label(p.max);
      const text=(key,value)=>createElement("text",{key},[value]);
      return createElement("vstack",{...base,spacing:4},[
        ...(title?[text("title",title)]:[]),meter,text("current",current),
        ...(min||max?[createElement("hstack",{key:"bounds"},[text("min",min),createElement("spacer",{},[]),text("max",max)])]:[])
      ]);
    }
    if (["table","chart","tabs","sidebar"].includes(tag)) {
      const p=props??{}, base={...p};
      const limit=(array,n)=>{if(!Array.isArray(array)||array.length>n)fail("component_limit");return array};
      const text=value=>{
        if(value===null||value===undefined)return "";
        if(typeof value!=="string"&&typeof value!=="number"&&typeof value!=="boolean")fail("invalid_component");
        if(String(value).length>2048)fail("component_limit");
        return String(value);
      };
      const label=(value,key,style={})=>createElement("text",{key,...style},[text(value)]);
      if(tag==="table"){
        const columns=limit(p.columns,8), rows=limit(p.rows,128);
        if(!columns.length)fail("invalid_component");
        delete base.columns;delete base.rows;
        const cells=columns.map((value,i)=>label(value,"header-"+i,{fontWeight:"bold"}));
        for(let i=0;i<rows.length;i++){
          const row=limit(rows[i],columns.length);
          for(let j=0;j<columns.length;j++)cells.push(label(row[j],"row-"+i+"-"+j));
        }
        return createElement("grid",{...base,columns:columns.length},cells);
      }
      if(tag==="chart"){
        // Explicit chart types use native plots. Keep legacy progress bars
        // unchanged for packages that did not opt into a plot type.
        if(p.type!==undefined){
          const data=plotData(p.type,p.data);
          const maximum=Math.max(1,...data.map(item=>Math.abs(item.value)));
          delete base.max;
          const fallback=data.map((item,i)=>createElement("vstack",{key:"plot-row-"+i,spacing:3},[
            createElement("hstack",{},[label(item.label,"label"),createElement("spacer",{},[]),label(item.value,"value")]),
            ...(p.type==="line"?[]:[createElement("progress",{value:Math.abs(item.value)/maximum,accessibilityLabel:item.label+" "+item.value},[])])
          ]));
          return registerNode("chartplot",{...base,data},fallback);
        }
        const data=limit(p.data,128), maximum=p.max??Math.max(1,...data.map(item=>item?.value??0));
        if(typeof maximum!=="number"||!Number.isFinite(maximum)||maximum<=0)fail("invalid_component");
        delete base.data;delete base.max;
        const bars=data.map((item,i)=>{
          if(!item||typeof item.value!=="number"||!Number.isFinite(item.value)||item.value<0||item.value>maximum)fail("invalid_component");
          return createElement("vstack",{key:"bar-"+i,spacing:3},[
            createElement("hstack",{key:"caption"},[label(item.label,"name"),createElement("spacer",{},[]),label(item.value,"value")]),
            createElement("progress",{key:"bar",frame:"max",value:item.value/maximum,accessibilityLabel:text(item.label)+" "+item.value},[])
          ]);
        });
        return createElement("vstack",base,bars);
      }
      const flattened=[];
      let visited=0;
      const walk=(items,depth=0)=>{
        if(++visited>4096||depth>16||flattened.length>32)fail("component_limit");
        if(Array.isArray(items)){for(const item of items)walk(item,depth+1);return}
        if(items===null||items===undefined||typeof items==="boolean")return;
        if(!nodes.has(items)||items.tag!=="tab")fail("invalid_component");
        flattened.push(items);
      };
      walk(children??[]);
      if(flattened.length>32)fail("component_limit");
      const values=new Set();
      for(const page of flattened){
        const value=page.props.value;
        if(typeof value!=="string"||!value||value.length>128||values.has(value))fail("invalid_component");
        values.add(value);
      }
      const selected=p.value??flattened[0]?.props.value??"";
      if(typeof selected!=="string"||(!values.has(selected)&&flattened.length))fail("invalid_component");
      const change=p.onChange;
      if(change!==undefined&&typeof change!=="function")fail("invalid_handler");
      delete base.value;delete base.onChange;
      const choices=flattened.map(page=>createElement("option",{key:page.props.value,value:page.props.value,disabled:page.props.disabled===true},[text(page.props.title??page.props.value)]));
      const selector=createElement("select",{key:"selector",presentation:tag,value:selected,accessibilityLabel:p.accessibilityLabel??(tag==="tabs"?"Tabs":"Sidebar"),...(change?{onChange:change}:{})},choices);
      const page=flattened.find(item=>item.props.value===selected);
      // Keep page identities distinct. Hidden pages never publish handlers.
      const body=page?createElement("vstack",{key:"page-"+selected,disabled:page.props.disabled===true},page.children):null;
      return createElement(tag==="tabs"?"vstack":"hstack",base,[selector,body]);
    }
    if(tag==="dialog"||tag==="sheet"){
      if(typeof props?.open!=="boolean")fail("invalid_component");
      if(!props.open)return null;
      if(props.onChange!==undefined&&typeof props.onChange!=="function")fail("invalid_handler");
    }
    return registerNode(tag,props,children);
  }
  // Selection authority belongs to the current rendered, enabled options,
  // not merely to a continuously mounted select handler.
  function selectionValues(children) {
    const values=new Set();
    const visit=item=>{
      if(Array.isArray(item)){for(const child of item)visit(child);return;}
      if(!item||item.tag!=="option"||item.props.disabled===true)return;
      const value=item.props.value;
      if(typeof value==="string"||typeof value==="number"&&Number.isFinite(value))values.add(String(value));
    };
    visit(children);
    return [...values].sort();
  }
  const acceptsValue=(handler,value)=>handler.selection===null||
    ((typeof value==="string"||typeof value==="number"&&Number.isFinite(value))&&handler.selection.includes(String(value)));
  function render(root) {
    requireOpen();
    if (!active) fail("paused");
    const nextHandlers = new Map(), nextIdentities = new Map();
    let count = 0, contentBytes = 0, images = 0, modals = 0;
    const charge = value => {contentBytes += boundedUTF8Length(JSON.stringify(value),512*1024-contentBytes,"tree_limit")};
    const nextRevision = revision + 1;
    // The DOM renderer flattens nested arrays and ignores empty children.
    // Share a sibling identity space across those same array boundaries;
    // a Fragment or conditional null must not remount a surviving keyed node.
    function visit(value, depth, parentPath, siblings, enabled = true) {
      if (++count > 4096 || depth > 48) fail("tree_limit");
      if (value === null || value === undefined || typeof value === "boolean") return null;
      if (Array.isArray(value)) return value.map(x => visit(x,depth+1,parentPath,siblings,enabled));
      const index=siblings.index++;
      if (typeof value === "string" || typeof value === "number" && Number.isFinite(value)) {const text=String(value);charge(text);return text;}
      if (!nodes.has(value)) fail("invalid_node");
      if(value.tag==="chartplot")plotData(value.props.type,value.props.data);
      if(["dialog","sheet"].includes(value.tag)&&++modals>1)fail("modal_limit");
      if(value.tag==="image"){
        const source=value.props.src;
        if(++images>8)fail("image_limit");
        if(typeof source!=="string"||source.length>1024||normalizePackagePath(source)!==source||!(/\.(png|jpe?g)$/i.test(source))||source.includes(":")||source.split("/").some(part=>part.startsWith(".")||["__build","__compiled"].includes(part.toLowerCase())))fail("invalid_image");
      }
      enabled = enabled && value.props.disabled !== true;
      const key=value.props.key;
      if(key!==undefined&&(typeof key!=="string"&&!Number.isSafeInteger(key)||String(key).length>128))fail("invalid_key");
      const part=JSON.stringify(key===undefined?["index",index]:["key",String(key)]);
      if(siblings.keys.has(part))fail("duplicate_key");siblings.keys.add(part);
      const path=parentPath+"/"+part;
      const props = Object.create(null), events = Object.create(null);
      if(Object.keys(value.props).length>128)fail("tree_limit");
      charge(value.tag);
      // Only select needs its children decoded before allocating event tokens.
      // A changed enabled-option set revokes old tokens, including when an
      // option is removed/disabled and reintroduced before a queued event runs.
      const selectChildren=value.tag==="select"?visit(value.children,depth+1,path+'/'+value.tag,{index:0,keys:new Set()},enabled):null;
      const selection=value.tag==="select"?selectionValues(selectChildren):null;
      for (const [key, item] of Object.entries(value.props)) {
        if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key) || ["constructor","prototype"].includes(key)) fail("invalid_prop");
        if (item === undefined) continue;
        if (["onClick","onChange","onInput","onSubmit"].includes(key)) {
          if (typeof item !== "function") fail("invalid_handler");
          // Disabled subtrees revoke event authority, including queued events.
          // Re-enabling a control allocates a fresh token rather than replaying it.
          if (!enabled) continue;
          const eventSelection=selection!==null&&["onChange","onInput"].includes(key)?selection:null;
          const identity=JSON.stringify([path,value.tag,value.props.key??null,key,eventSelection]);
          const existing=identities.get(identity);
          const id=existing?.id ?? "e"+(++serial);
          const first=existing?.first ?? nextRevision;
          nextIdentities.set(identity,{id,first});
          nextHandlers.set(id, {kind:key, fn:item, first, selection:eventSelection});
          events[key] = id;
        } else {
          if (/^on/i.test(key) || typeof item === "function") fail("invalid_prop");
          props[key] = copyJSON(item);
          charge(key);charge(props[key]);
        }
      }
      return {tag:value.tag, props, events, children:value.tag==="select"?selectChildren:visit(value.children, depth+1, path+'/'+value.tag,{index:0,keys:new Set()},enabled)};
    }
    const tree = visit(root, 0, 'root',{index:0,keys:new Set()});
    if(modals){
      // A modal owns event authority for its lifetime. Strip background
      // tokens from the frame and identity map as well as the dispatch map,
      // so events queued before opening cannot revive after dismissal.
      const allowed=new Set();
      const restrict=(value,inside=false)=>{
        if(Array.isArray(value)){for(const child of value)restrict(child,inside);return;}
        if(!value||typeof value!=="object")return;
        inside=inside||value.tag==="dialog"||value.tag==="sheet";
        if(inside){for(const id of Object.values(value.events))allowed.add(id);}
        else value.events=Object.create(null);
        restrict(value.children,inside);
      };
      restrict(tree);
      for(const id of nextHandlers.keys())if(!allowed.has(id))nextHandlers.delete(id);
      for(const [identity,entry] of nextIdentities)if(!allowed.has(entry.id))nextIdentities.delete(identity);
    }
    // Validate the complete frame, not just its UTF-16 tree length. The
    // incremental charge above prevents accumulating many large prop values.
    // Publish a data-only snapshot; callbacks stay in this realm.
    const snapshot = {revision:nextRevision, tree, ...(inputAck?{inputAck}:{})};
    boundedUTF8Length(JSON.stringify(snapshot),512*1024,"tree_limit");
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
    if (closed || !active || pending >= 64) return Promise.resolve(false);
    // Capture the full event before enqueue. A host must not be able to
    // retarget an admitted event by mutating its object while it waits.
    let captured;
    try {
      captured=copyJSON(event);
      boundedUTF8Length(JSON.stringify(captured),64*1024);
    } catch { return Promise.resolve(false); }
    const {revision:eventRevision,id,kind,inputSequence,value=null}=captured??{};
    if(!Number.isSafeInteger(eventRevision)||eventRevision<1||eventRevision>revision||typeof id!=="string")return Promise.resolve(false);
    const generation=epoch, handler=handlers.get(id);
    if(!handler || eventRevision<handler.first || handler.kind!==kind || !acceptsValue(handler,value))return Promise.resolve(false);
    const ack=Number.isSafeInteger(inputSequence)&&inputSequence>0?{id,sequence:inputSequence}:null;
    pending++;
    return enqueue(async () => {
      if(closed || !active || generation!==epoch)return false;
      const current=handlers.get(id);
      if(!current || eventRevision<current.first || current.kind!==kind || !acceptsValue(current,value))return false;
      inputAck=ack;
      userAction=kind==="onClick"||kind==="onSubmit";
      try {await current.fn(value);return !closed && active && generation===epoch;}
      catch(error){if(!closed && active && generation===epoch)onError(error);return false;}
      finally {inputAck=null;userAction=false}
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
    const results=[], generation=epoch;
    const report=error=>{if(!closed&&generation===epoch)onError(error)};
    for(const fn of [...(lifecycle.get(event)??[])]){
      // A callback may navigate again or start detached asynchronous work.
      // Count it before invocation so it cannot inherit a click's mutation
      // authority or escape the native driver's end-of-turn idle check.
      lifecyclePending++;
      try{
        results.push(Promise.resolve(fn(value)).catch(report).finally(()=>lifecyclePending--));
      }catch(error){
        lifecyclePending--;
        report(error);
      }
    }
    return Promise.allSettled(results);
  }
  async function request(method, args = null) {
    requireOpen();
    if (!active || typeof method !== "string" || !allowed.has(method)) fail("bridge_denied");
    if(actionMethods.has(method)&&(!userAction||lifecyclePending!==0))fail("user_action_required");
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
  function pause() { if (!closed && active) { active=false; userAction=false; epoch++; cancelRequests(); return emit("pause"); } return Promise.resolve(); }
  function resume() { if (!closed && !active) { active=true; return emit("resume"); } return Promise.resolve(); }
  // Native hosts may retain an idle realm, but cannot safely suspend arbitrary
  // user continuations in flight. Detached RPC also prevents idle suspension.
  const isQuiescent=()=>!closed&&pending===0&&pendingRequests.size===0&&lifecyclePending===0;
  let closing=null, signalClosed;
  const whenClosed=new Promise(resolve=>{signalClosed=resolve});
  function close() {
    if (closed) return closing;
    closed=true; active=false; userAction=false; epoch++; signalClosed(); cancelRequests(); handlers.clear(); identities.clear();
    closing=emit("close"); lifecycle.clear(); allowed.clear();
    return closing;
  }
  async function navigate(path,params){
    requireOpen();if(!active)fail("paused");
    if(history.length>=64)fail("navigation_limit");
    const next=normalizeRoute(path,params);
    const generation=epoch;
    history.push(currentRoute);currentRoute=next;
    await emit("navigate",currentRoute);return !closed&&active&&generation===epoch;
  }
  async function back(){
    requireOpen();if(!active)fail("paused");
    if(!history.length)return false;
    const generation=epoch;
    currentRoute=history.pop();await emit("navigate",currentRoute);return !closed&&active&&generation===epoch;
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
  return Object.freeze({globals:Object.freeze({ScriptWidget,$element:Object.freeze({createElement}),$render:render,$ui}),dispatch,pause,resume,close,isQuiescent,whenClosed,isOpen:()=>!closed,isActive:()=>!closed&&active});
}


// Same-realm session launcher. The host must impose an isolated realm,
// execution deadlines and termination; never evaluate untrusted code in the UI.

// This capability is issued only by trusted editor hosts. The mock adapter
// never forwards a request, even if a caller accidentally supplies real grants.
function previewAdapter() {
  const store=new Map();
  const arity={getString:1,getJSON:1,setString:2,setJSON:2,compareAndSetString:3,compareAndSetJSON:3,remove:1,keys:0,clear:0};
  // Deliberately fixed synthetic time: no real health readings or personal
  // calendar data are copied into an editor realm.
  const start="2000-01-01T00:00:00.000Z",end="2000-01-01T12:00:00.000Z";
  const reading=(value,unit,instant=false)=>({value,unit,hasSamples:true,start:instant?end:start,end,source:"preview"});
  const fixtures={
    "calendar.authorizationStatus":"authorized",
    "calendar.calendars":[{id:"preview-calendar",title:"Sample calendar"}],
    "calendar.events":{status:"empty",items:[],source:"preview",stale:false,truncated:false},
    "reminders.authorizationStatus":"authorized",
    "reminders.lists":[{id:"preview-list",title:"Sample reminders"}],
    "reminders.items":{status:"empty",items:[],source:"preview",stale:false,truncated:false},
    "contacts.selected":[{id:"preview-contact",name:"Sample contact",organization:"",phones:[],emails:[]}],
    "notifications.status":{authorization:"authorized"},
    "notifications.pending":[],
    "health.authorizationStatus":"notDisclosed",
    "health.stepCountToday":reading(4200,"count"),
    "health.activeEnergyToday":reading(240,"kcal"),
    "health.heartRateLatest":reading(68,"bpm",true)
  };
  const allowed=[...Object.keys(arity).map(name=>"storage."+name),...Object.keys(fixtures),"health.dailyStatistics"];
  const invalid=()=>{throw Error("[interface:invalid_arguments]")};
  const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==="object"?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
  function invoke(method,args) {
    if(method==="health.dailyStatistics"){
      const metrics={steps:[4200,"count","sum"],activeEnergy:[240,"kcal","sum"],walkingDistance:[3000,"m","sum"],water:[1200,"mL","sum"],bodyMass:[65,"kg","average"],heartRate:[68,"count/min","average"]};
      if(!args||typeof args!=="object"||Array.isArray(args)||Object.keys(args).some(k=>!["metric","days"].includes(k))||!Object.hasOwn(metrics,args.metric))invalid();
      const days=args.days??7;if(!Number.isInteger(days)||days<1||days>31)invalid();
      const [value,unit,aggregation]=metrics[args.metric];
      return {metric:args.metric,unit,aggregation,timeZone:"UTC",source:"preview",items:Array.from({length:days},(_,i)=>({date:new Date(Date.UTC(2000,0,1+i-days+1)).toISOString().slice(0,10),value:aggregation==="average"?value:value+i*10,hasSamples:true}))};
    }
    if(Object.hasOwn(fixtures,method)){
      if(args!==null&&(!["calendar.events","reminders.items"].includes(method)||typeof args!=="object"||Array.isArray(args)))invalid();
      return copyJSON(fixtures[method]);
    }
    const name=method.slice(8);
    if(!method.startsWith("storage.")||!Object.hasOwn(arity,name)||!Array.isArray(args)||args.length!==arity[name])invalid();
    if(name==="keys")return [...store.keys()].sort();
    if(name==="clear"){store.clear();return true}
    const key=args[0];
    if(typeof key!=="string"||!key||boundedUTF8Length(key,256,"invalid_key")>256)invalid();
    if(name==="remove"){store.delete(key);return true}
    const kind=name.endsWith("JSON")?"j":"s", previous=store.get(key);
    const value=previous?.kind===kind?previous.value:kind==="j"?"{}":"";
    if(name.startsWith("get"))return kind==="j"?JSON.parse(value):value;
    const encode=v=>{
      if(kind==="s"?typeof v!=="string":!v||typeof v!=="object"||Array.isArray(v))invalid();
      const encoded=kind==="s"?v:JSON.stringify(canonical(v));
      boundedUTF8Length(encoded,64*1024,"storage_limit");return encoded;
    };
    const cas=name.startsWith("compare");
    if(cas){
      const expected=encode(args[1]);
      // Production CAS treats an existing key of another storage type as
      // a conflict, not a missing key. Preserve that rule in draft previews.
      if((previous&&previous.kind!==kind)||expected!==value)return false;
    }
    const next=encode(args[cas?2:1]);
    let bytes=0;
    for(const [k,v] of store)if(k!==key)bytes+=boundedUTF8Length(k,256)+boundedUTF8Length(v.value,64*1024);
    bytes+=boundedUTF8Length(key,256)+boundedUTF8Length(next,64*1024);
    if(bytes>256*1024||(!store.has(key)&&store.size>=128))throw Error("[interface:storage_limit]");
    store.set(key,{kind,value:next});return true;
  }
  return {methods:allowed,invoke,clear:()=>store.clear()};
}

// Engine-neutral entry point: native hosts own their JS realm, deadlines,
// permission checks and renderer. No DOM, Worker or browser globals needed.
function beginInterface({prepared, route, evaluate, evaluateImport, publish, invoke, methods=[], onError=()=>{}}) {
  if(!prepared?.ok || typeof prepared.code!=="string" || prepared.interface?.entry!=="app.jsx")throw Error("[interface:invalid_prepared]");
  if(typeof evaluate!=="function" || typeof publish!=="function")throw new TypeError("An isolated evaluator and renderer are required");
  let count=0, launchError=null;
  const preview=methods.includes("preview.local")?previewAdapter():null;
  if(preview){methods=preview.methods;invoke=preview.invoke;}
  // Trusted native launchers may supply initial system/device snapshots.
  // Never invent values or derive native authority from a package manifest.
  const infoFields={
    system:["appInfo","locale","preferredLanguages","timeZone","is24HourClock","calendarInfo","systemUptime","memory","thermalState","lowPowerMode","brightness","reduceMotionEnabled","platform","hostName","processName","osVersionString","processorCount","activeProcessorCount"],
    device:["screen","language","model","name","battery","systemVersion","isdarkmode","totalDiskSpace","freeDiskSpace"]
  };
  const info=Object.create(null), infoCapabilities=[];
  for(const [group,fields] of Object.entries(infoFields)){
    info[group]=Object.create(null);
    const supplied=preview?null:prepared.hostInfo?.[group];
    if(!supplied||typeof supplied!=="object"||Array.isArray(supplied))continue;
    for(const field of fields){
      if(!Object.hasOwn(supplied,field))continue;
      info[group][field]=copyJSON(supplied[field]);
      infoCapabilities.push(group+"."+field);
    }
  }
  const session=createInterfaceSession({route,invoke,methods,onError,localCapabilities:["file.exists","file.read","file.readJSON","file.list","file.isDirectory",...infoCapabilities],publish:frame=>{publish(frame);count++}});
  if(preview)session.whenClosed.then(preview.clear);
  const loaded=new Set(), loading=new Set();
  // Apply the same path policy to imports and snapshot resources, even when
  // the native compiler supplied the prepared data instead of prepareInterface.
  const publicPath=path=>path!==null&&!path.split("/").some(part=>part.startsWith(".")||["__build","__compiled"].includes(part.toLowerCase()));
  const modules=Object.create(null);
  for(const [path,module] of Object.entries(prepared.imports??{})){
    if(normalizePackagePath(path)===path&&publicPath(path)&&/\.(jsx?|mjs)$/i.test(path)&&path.toLowerCase()!=="app.jsx"&&module?.ok===true&&typeof module.code==="string")modules[path]=module.code;
  }
  const $import=relative=>{
    if(!session.isOpen())throw Error("[interface:closed]");
    if(!session.isActive())throw Error("[interface:paused]");
    const path=normalizePackagePath(relative);
    if(!publicPath(path)||!Object.hasOwn(modules,path)||typeof evaluateImport!=="function")return false;
    if(loaded.has(path))return true;
    if(loading.has(path))throw Error("[interface:cyclic_import]");
    loading.add(path);
    try{evaluateImport(modules[path]);loaded.add(path);return true}finally{loading.delete(path)}
  };
  const localFiles=Object.create(null);
  for(const [path,value] of Object.entries(prepared.fileSnapshot??{})){
    if(typeof value==="string"&&normalizePackagePath(path)===path&&publicPath(path))localFiles[path]=value;
  }
  // All synchronous file operations are over the captured package only.
  // No platform filesystem traversal, mutation or generic native access.
  const requireFiles=()=>{if(!session.isOpen())throw Error("[interface:closed]");if(!session.isActive())throw Error("[interface:paused]")};
  const fileNames=Object.keys(localFiles).sort();
  const directories=new Map([["",new Set()]]);
  for(const file of fileNames){
    const parts=file.split("/");
    for(let i=0;i<parts.length;i++){
      const parent=parts.slice(0,i).join("/");
      if(!directories.has(parent))directories.set(parent,new Set());
      directories.get(parent).add(parts[i]);
    }
  }
  const directoryName=path=>path===""||path==="."?"":normalizePackagePath(path);
  const readFile=path=>{requireFiles();const name=normalizePackagePath(path);return name!==null&&Object.hasOwn(localFiles,name)?localFiles[name]:""};
  const $file=Object.freeze({
    exists(path){requireFiles();const name=normalizePackagePath(path);return name!==null&&Object.hasOwn(localFiles,name)},
    read:readFile,
    readJSON(path){const text=readFile(path);try{const value=JSON.parse(text);return value&&typeof value==="object"&&!Array.isArray(value)?value:{}}catch{return {}}},
    list(path=""){requireFiles();const name=directoryName(path);return name===null?[]:[...(directories.get(name)??[])].sort()},
    isDirectory(path=""){requireFiles();const name=directoryName(path);return name!==null&&directories.has(name)}
  });
  const storageNames=["getString","setString","getJSON","setJSON","compareAndSetString","compareAndSetJSON","remove","keys","clear"];
  const $storage=Object.freeze(Object.fromEntries(storageNames.map(name=>[name,(...args)=>session.globals.$ui.request("storage."+name,args)])));
  // Match Widget fetch's text/base64 and metadata result shapes. The host
  // still owns every network permission, redirect and transport decision.
  const httpRequest=async(method,url,params,metadata=false)=>{
    if(typeof url!=="string"||!url||url.length>8192)throw Error("[interface:invalid_arguments]");
    const options=copyJSON(params??{});
    if(!options||typeof options!=="object"||Array.isArray(options))throw Error("[interface:invalid_arguments]");
    const job={url,method,metadata,base64:options.responseType==="base64"};
    if(options.headers!==undefined){
      if(!options.headers||typeof options.headers!=="object"||Array.isArray(options.headers)||Object.keys(options.headers).length>64||
        Object.entries(options.headers).some(([name,value])=>!name||name.length>128||typeof value!=="string"||value.length>8192))throw Error("[interface:invalid_arguments]");
      job.headers=options.headers;
    }
    const timeout=options.timeoutInterval??options.timeout;
    if(timeout!==undefined){
      if(typeof timeout!=="number"||!Number.isFinite(timeout)||timeout<=0)throw Error("[interface:invalid_arguments]");
      job.timeout=timeout;
    }
    if(options.body!==undefined){
      if(typeof options.body==="string")job.body=options.body;
      else{job.body=JSON.stringify(options.body);job.jsonBody=true}
    }
    return session.globals.$ui.request("http.request",job);
  };
  const $http=Object.freeze({
    isAvailable:()=>session.globals.$ui.isAvailable("http.request"),
    get:(url,params)=>httpRequest("GET",url,params),
    getResponse:(url,params)=>httpRequest("GET",url,params,true),
    post:(url,params)=>httpRequest("POST",url,params),
    put:(url,params)=>httpRequest("PUT",url,params),
    patch:(url,params)=>httpRequest("PATCH",url,params),
    delete:(url,params)=>httpRequest("DELETE",url,params)
  });
  const fetch=$http.get;
  const dataService=(group,readNames,writeNames)=>{
    const request=(name,args=null)=>session.globals.$ui.request(group+"."+name,args);
    const available=()=>session.globals.$ui.isAvailable(group+".authorizationStatus");
    return Object.freeze({
      isAvailable:available,
      authorizationStatus:async()=>available()?request("authorizationStatus"):"unavailable",
      requestAuthorization:()=>request("requestAuthorization"),
      ...Object.fromEntries(readNames.map(name=>[name,(options=null)=>request(name,options)])),
      ...Object.fromEntries(writeNames.map(name=>[name,options=>request(name,options)]))
    });
  };
  const $calendar=dataService("calendar",["calendars","events"],["create","update","delete"]);
  const $reminders=dataService("reminders",["lists","items"],["create","update","setCompleted","delete"]);
  const $photos=dataService("photos",["items"],[]);
  const $music=dataService("music",["current"],[]);
  const $location=dataService("location",["current","isAuthorizedForWidgetUpdates"],[]);
  const $health=dataService("health",["stepCountToday","activeEnergyToday","heartRateLatest","sleepSummary","activitySummary","workouts","dailyStatistics"],[]);
  const $contacts=Object.freeze({
    isAvailable:()=>session.globals.$ui.isAvailable("contacts.selected"),
    selected:()=>session.globals.$ui.request("contacts.selected")
  });
  const $weather=Object.freeze({
    isAvailable:()=>session.globals.$ui.isAvailable("weather.forecast"),
    forecast:options=>session.globals.$ui.request("weather.forecast",options)
  });
  const $notifications=Object.freeze({
    isAvailable:()=>session.globals.$ui.isAvailable("notifications.status"),
    status:()=>session.globals.$ui.request("notifications.status"),
    pending:()=>session.globals.$ui.request("notifications.pending"),
    schedule:options=>session.globals.$ui.request("notifications.schedule",options),
    cancel:key=>session.globals.$ui.request("notifications.cancel",key)
  });
  const infoService=group=>Object.freeze({
    isAvailable:()=>session.isActive()&&Object.keys(info[group]).length>0,
    ...Object.fromEntries(infoFields[group].map(field=>[field,()=>{
      if(!session.isOpen())throw Error("[interface:closed]");
      if(!session.isActive())throw Error("[interface:paused]");
      if(!Object.hasOwn(info[group],field))throw Error("[interface:unsupported_platform]");
      return copyJSON(info[group][field]);
    }]))
  });
  const $system=infoService("system"),$device=infoService("device");
  const globals=Object.freeze({...session.globals,$file,$storage,$import,$http,fetch,$fetch:fetch,$calendar,$reminders,$photos,$music,$location,$health,$contacts,$notifications,$weather,$system,$device,$error:message=>{launchError=String(message).slice(0,512);throw Error("[interface:script_error] "+launchError)}});
  const evaluation=(async()=>{
    await evaluate(prepared.code+"\n;return await $main();",globals);
    if(!session.isOpen())throw Error("[interface:closed]");
    if(launchError!==null)throw Error("[interface:script_error] "+launchError);
    if(count===0)throw Error("[interface:missing_render]");
    return session;
  })();
  // An evaluator can remain pending even after cancellation. Never let a
  // closed startup wait indefinitely or become ready after its first frame.
  const ready=Promise.race([evaluation,session.whenClosed.then(()=>{throw Error("[interface:closed]")})])
    .catch(error=>{session.close();throw error});
  // Return the live handle synchronously so hosts can cancel startup before
  // a pending native operation or the first render has completed.
  return Object.freeze({session,ready});
}

// Browser and existing adapters retain the original Promise-based contract.
async function launchInterface(options) {
  return await beginInterface(options).ready;
}

// Adapter for native JavaScript engines. The host owns the guarded evaluator,
// serial engine queue, operation deadlines, permission checks and native UI.
// All cross-engine payloads are JSON strings; callbacks and JS handles remain
// within the engine. This adapter never uses DOM or browser services.

function createNativeInterfaceDriver({evaluate,evaluateImport,publish,invoke,methods=[],onError=()=>{}}) {
  if([evaluate,publish,invoke,onError].some(fn=>typeof fn!=="function"))throw TypeError("Missing native interface adapter");
  let phase="idle",session=null,generation=0,busy=false;
  const granted=[...new Set(methods.filter(m=>typeof m==="string"&&/^[a-z][A-Za-z0-9.]{0,63}$/.test(m)))].slice(0,64);
  const message=e=>String(e?.message??e??"Interface failed").slice(0,512);
  const error=e=>{if(phase!=="closed"){close();onError(message(e))}};
  const finish=(callback,ok,detail="")=>{if(typeof callback==="function")callback(ok,detail)};
  function close(){
    if(phase==="closed")return;
    phase="closed";generation++;busy=false;
    const old=session;session=null;old?.close();
  }
  function start(preparedJSON,routeJSON,complete){
    if(phase!=="idle"){finish(complete,false,"[interface:already_started]");return}
    phase="starting";const epoch=++generation;
    try{
      boundedUTF8Length(preparedJSON,32*1024*1024);
      boundedUTF8Length(routeJSON,8192);
      const prepared=JSON.parse(preparedJSON),route=JSON.parse(routeJSON);
      const handle=beginInterface({prepared,route,evaluate,evaluateImport,methods:granted,
        publish:frame=>{if(generation===epoch&&["starting","ready","resuming"].includes(phase))publish(JSON.stringify(frame))},
        invoke:async(method,args)=>{
          if(generation!==epoch||!["starting","ready","resuming"].includes(phase))throw Error("[interface:cancelled]");
          const response=await invoke(method,JSON.stringify(copyJSON(args)));
          boundedUTF8Length(response,512*1024);
          const result=JSON.parse(response);
          if(result?.ok!==true)throw Error(message(result?.error??"[interface:bridge_denied]"));
          return copyJSON(result.value??null);
        },onError:error});
      session=handle.session;
      // User code can synchronously trigger host closure during startup.
      if(generation!==epoch){session.close();session=null}
      handle.ready.then(()=>{
        if(generation!==epoch){finish(complete,false,"[interface:cancelled]");return}
        if(!session?.isQuiescent()){
          close();finish(complete,false,"[interface:detached_rpc]");return;
        }
        phase="ready";finish(complete,true)
      },e=>{const current=generation===epoch;if(current)close();finish(complete,false,current?message(e):"[interface:cancelled]")});
    }catch(e){close();finish(complete,false,message(e))}
  }
  function dispatch(eventJSON,complete){
    if(phase!=="ready"||busy||!session){finish(complete,false);return}
    const epoch=generation;busy=true;
    try{
      boundedUTF8Length(eventJSON,64*1024);
      const event=copyJSON(JSON.parse(eventJSON));
      session.dispatch(event).then(accepted=>{
        if(generation===epoch&&phase==="ready"&&!session?.isQuiescent()){
          close();finish(complete,false,"[interface:detached_rpc]");return;
        }
        busy=false;finish(complete,generation===epoch&&phase==="ready"&&accepted===true);
      },e=>{busy=false;finish(complete,false,message(e));error(e)});
    }catch(e){busy=false;finish(complete,false,message(e))}
  }
  // Only an idle session (including lifecycle callbacks) can be retained
  // safely. Hosts must terminate an in-flight realm instead of granting a
  // new turn to stale continuations.
  function transition(from,during,to,action,complete){
    if(phase!==from||busy||!session||!session.isQuiescent()){finish(complete,false,"[interface:busy]");return}
    const epoch=generation;phase=during;busy=true;
    Promise.resolve().then(()=>{if(generation!==epoch)throw Error("[interface:cancelled]");return session[action]()}).then(()=>{
      if(generation!==epoch){finish(complete,false,"[interface:cancelled]");return}
      if(!session?.isQuiescent()){
        close();finish(complete,false,"[interface:detached_rpc]");return;
      }
      busy=false;phase=to;finish(complete,true);
    },e=>{if(generation===epoch){close();onError(message(e))}finish(complete,false,message(e))});
  }
  function pause(complete){transition("ready","pausing","paused","pause",complete)}
  function resume(complete){transition("paused","resuming","ready","resume",complete)}
  return Object.freeze({start,dispatch,pause,resume,close});
}

// QuickJS hosts expose two raw engine functions only during trusted boot.
// The UI host must separately check installation identity, per-turn deadlines,
// platform grants, cancellation and RPC argument types. No generic native calls.

function installQuickJSInterface(global) {
  "use strict";
  const native=global.__swNative, evaluateGlobal=global.__swEvaluate;
  if(typeof native!=="function"||typeof evaluateGlobal!=="function")throw Error("[interface:missing_engine_bridge]");
  delete global.__swNative;
  delete global.__swEvaluate;
  if(global.__swNative!==undefined||global.__swEvaluate!==undefined)throw Error("[interface:bridge_exposed]");
  const parse=JSON.parse, stringify=JSON.stringify;
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
  const pending=new Map();
  let driver=null,secret=null,rpcID=0,closed=false;
  const send=(op,json)=>native("interface."+op,json);
  const cancel=()=>{for(const entry of pending.values())entry.reject(Error("[interface:cancelled]"));pending.clear()};
  function invoke(method,args){
    if(closed||pending.size>=16)throw Error("[interface:bridge_busy]");
    const id=++rpcID;
    return new Promise((resolve,reject)=>{
      pending.set(id,{resolve,reject});
      try{
        const response=send("invoke",stringify({id,method,args}));
        if(response!==null&&response!==undefined){
          pending.delete(id);resolve(response);
        }
      }catch(e){pending.delete(id);reject(e)}
    });
  }
  function boot(token,methodsJSON){
    if(secret!==null||typeof token!=="string"||!(/^[0-9a-f]{32,128}$/).test(token))throw Error("[interface:invalid_boot]");
    boundedUTF8Length(methodsJSON,8192);
    const methods=parse(methodsJSON);
    if(!Array.isArray(methods))throw Error("[interface:invalid_boot]");
    secret=token;
    delete global.__swInterfaceBoot;
    driver=createNativeInterfaceDriver({
      evaluate:(code,globals)=>{
        for(const [key,value] of Object.entries(globals))Object.defineProperty(global,key,{value,writable:false,configurable:false});
        return new AsyncFunction(...Object.keys(globals),code)(...Object.values(globals));
      },
      evaluateImport:code=>evaluateGlobal(code,"interface-import.js"),
      publish:frame=>send("frame",frame),
      invoke,methods,
      onError:error=>{closed=true;cancel();send("error",String(error).slice(0,512))}
    });
    return "1";
  }
  function command(token,kind,first,second){
    // Never authorize based on a globally visible driver name alone.
    if(secret===null||token!==secret||closed)return "0";
    if(kind==="resolve"){
      const id=Number(first),entry=pending.get(id);
      if(!entry||!Number.isSafeInteger(id))return "0";
      pending.delete(id);
      try{boundedUTF8Length(second,512*1024);entry.resolve(second)}
      catch(e){entry.reject(e)}
      return "1";
    }
    if(kind==="close"){closed=true;cancel();driver.close();return "1"}
    if(!["start","dispatch","pause","resume"].includes(kind))return "0";
    const complete=(ok,detail)=>send("complete",stringify({kind,ok,detail:String(detail??"").slice(0,512)}));
    if(kind==="start")driver.start(first,second,complete);
    else if(kind==="dispatch")driver.dispatch(first,complete);
    else driver[kind](complete);
    return "1";
  }
  Object.defineProperty(global,"__swInterfaceBoot",{value:boot,writable:false,configurable:true});
  Object.defineProperty(global,"__swInterfaceCommand",{value:command,writable:false,configurable:false});
}

Object.defineProperty(globalThis,"ScriptWidgetInterfaceCore",{value:Object.freeze({beginInterface,createNativeInterfaceDriver,installQuickJSInterface}),writable:false,configurable:false});
})();
