// Persistent interface realm adapter. This is not a security sandbox: only
// run within an isolated realm, with a separately authorized host adapter.
import { normalizeRoute } from "./contract.js";
import { normalizePackagePath } from "../packageFiles.js";
import { copyJSON, boundedUTF8Length } from "./payload.js";
export { copyJSON } from "./payload.js";

export function createInterfaceSession({ route, publish, invoke, methods = [], localCapabilities = [], onError = () => {} }) {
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

