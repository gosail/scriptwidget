// Incremental, keyed DOM adapter. Host owns the trusted presentation surface
// and all resource/WebView access. No arbitrary HTML or CSS is injected here.
export function createInterfaceRenderer({root, dispatch, document:doc=root?.ownerDocument, createWebView, onError=()=>{}}) {
  if(!root||!doc||typeof dispatch!=="function")throw new TypeError("Missing renderer adapter");
  const tags={vstack:"div",hstack:"div",zstack:"div",scrollview:"div",list:"div",text:"span",button:"button",textfield:"input",textarea:"textarea",checkbox:"input",toggle:"input",slider:"input",select:"select",option:"option",spacer:"div",divider:"hr",form:"form",webview:"div"};
  const eventNames={onClick:"click",onInput:"input",onChange:"change",onSubmit:"submit",onMessage:"message"};
  const voidTags=new Set(["textfield","checkbox","toggle","slider","divider"]);
  let revision=0,disposed=false,records=[];
  const handles=new Set();
  const number=(x,fallback,min,max)=>{const n=typeof x==="number"||typeof x==="string"&&/^-?\d+(?:\.\d+)?$/.test(x)?Number(x):NaN;return Number.isFinite(n)?Math.min(max,Math.max(min,n)):fallback};
  const flatten=(v,out=[])=>{if(Array.isArray(v))for(const x of v)flatten(x,out);else if(v!==null)out.push(v);return out};
  const keyOf=(v,i)=>typeof v==="object"&&v.props?.key!==undefined?"k:"+String(v.props.key):"i:"+i;
  const tagOf=v=>typeof v==="string"?"#text":v.tag;
  function validate(tree,rev){
    let count=0;
    function visit(v,depth){
      if(++count>4096||depth>48)throw Error("[interface:tree_limit]");
      if(v===null||typeof v==="string")return;
      if(Array.isArray(v)){for(const child of v)visit(child,depth+1);return}
      if(!v||typeof v!=="object"||!Object.hasOwn(tags,v.tag))throw Error("[interface:unsupported_tag]");
      const p=v.props??{},e=v.events??{};
      if(p.key!==undefined&&(typeof p.key!=="string"&&!Number.isSafeInteger(p.key)||String(p.key).length>128))throw Error("[interface:invalid_key]");
      for(const [kind,id] of Object.entries(e))if(!Object.hasOwn(eventNames,kind)||typeof id!=="string"||!(/^(e\d+|\d+:\d+)$/.test(id)))throw Error("[interface:invalid_event]");
      if(v.tag==="webview"){
        if(typeof createWebView!=="function")throw Error("[interface:webview_unavailable]");
        if((typeof p.html==="string")===(typeof p.src==="string"))throw Error("[interface:invalid_webview]");
        if(typeof p.src==="string"&&(!/^[A-Za-z0-9_-][A-Za-z0-9_./-]*\.html?$/i.test(p.src)||p.src.split("/").some(x=>x===".."||x==="."||!x)))throw Error("[interface:invalid_webview_source]");
      }
      const kids=v.children??[];visit(kids,depth+1);
      const keys=new Set();for(const [i,child] of flatten(kids).entries()){const key=keyOf(child,i);if(keys.has(key))throw Error("[interface:duplicate_key]");keys.add(key)}
    }
    visit(tree,0);
    const keys=new Set();for(const [i,v] of flatten(tree).entries()){const k=keyOf(v,i);if(keys.has(k))throw Error("[interface:duplicate_key]");keys.add(k)}
  }
  function dispose(record){for(const child of record.children??[])dispose(child);if(record.handle&&handles.delete(record.handle)){try{record.handle.close()}catch{}}}
  function configure(record,v){
    const el=record.el,p=v.props??{},tag=v.tag,previous=record.props??{};
    const styles={display:"",flexDirection:"",gap:"",padding:"",minWidth:"",minHeight:"",overflow:"",gridTemplateAreas:"",width:"",flex:"",whiteSpace:"",fontSize:"",fontWeight:""};
    if(["vstack","hstack","zstack","scrollview","list","form"].includes(tag)){
      Object.assign(styles,{display:"flex",flexDirection:tag==="hstack"?"row":"column",gap:number(p.spacing,0,0,128)+"px",padding:number(p.padding,0,0,128)+"px",minWidth:"0",minHeight:"0"});
      if(tag==="scrollview"||tag==="list")styles.overflow="auto";
      if(tag==="zstack"){styles.display="grid";styles.gridTemplateAreas='"stack"'}
    }
    if(p.frame==="max")Object.assign(styles,{width:"100%",flex:"1",minHeight:"0"});
    if(tag==="spacer")styles.flex="1";
    if(tag==="text"){
      styles.whiteSpace="pre-wrap";const fonts={title:"1.5rem",headline:"1.125rem",caption:"0.8rem",body:"1rem"};
      if(Object.hasOwn(fonts,p.font))styles.fontSize=fonts[p.font];
      const weights={bold:"700",semibold:"600",medium:"500",regular:"400"};if(Object.hasOwn(weights,p.fontWeight))styles.fontWeight=weights[p.fontWeight];
    }
    Object.assign(el.style,styles);
    if(tag==="button")el.type="button";
    if(tag==="textfield")el.type="text";
    if(tag==="checkbox"||tag==="toggle")el.type="checkbox";
    if(tag==="slider"){el.type="range";el.min=String(number(p.min,0,-1e9,1e9));el.max=String(number(p.max,100,-1e9,1e9));el.step=String(number(p.step,1,0.00001,1e9))}
    if(["textfield","textarea","select","slider","option"].includes(tag)&&["string","number"].includes(typeof p.value)&&!record.composing&&el.value!==String(p.value)&&(previous.value!==p.value||!record.initialized))el.value=String(p.value);
    if((tag==="checkbox"||tag==="toggle")&&(!record.initialized||p.checked!==previous.checked||p.value!==previous.value))el.checked=p.checked===true||p.value===true;
    if(["textfield","textarea"].includes(tag))el.placeholder=typeof p.placeholder==="string"?p.placeholder:"";
    if(["textfield","textarea","checkbox","toggle","button","select","slider"].includes(tag))el.disabled=p.disabled===true;
    if(typeof p.accessibilityLabel==="string")el.setAttribute("aria-label",p.accessibilityLabel);else el.removeAttribute("aria-label");
    record.events=v.events??{};record.props=p;record.initialized=true;
  }
  function create(v,key){
    const tag=tagOf(v);
    if(tag==="#text")return {tag,key,el:doc.createTextNode(v),children:[]};
    const el=doc.createElement(tags[tag]),record={tag,key,el,children:[],events:{},props:{},composing:false,initialized:false};
    function emit(kind,event){
      if(disposed||!record.events[kind])return;
      if(kind==="onSubmit")event.preventDefault();event.stopPropagation();
      if(kind==="onInput"&&(record.composing||event.isComposing))return;
      let value=null;
      if(tag==="checkbox"||tag==="toggle")value=el.checked;
      else if(tag==="slider")value=Number(el.value);
      else if(["textfield","textarea","select"].includes(tag))value=el.value;
      Promise.resolve(dispatch({revision,id:record.events[kind],kind,value})).catch(onError);
    }
    for(const [kind,name] of Object.entries(eventNames))if(kind!=="onMessage")el.addEventListener(name,event=>emit(kind,event));
    if(tag==="form")el.addEventListener("submit",e=>e.preventDefault());
    if(tag==="textfield"||tag==="textarea"){
      el.addEventListener("compositionstart",()=>{record.composing=true});
      el.addEventListener("compositionend",event=>{record.composing=false;emit("onInput",event)});
    }
    return record;
  }
  function compatible(record,v){return record&&record.tag===tagOf(v)&&(record.tag!=="webview"||(record.props.html===v.props?.html&&record.props.src===v.props?.src))}
  function reconcile(parent,old,values,stack=false){
    const byKey=new Map(old.map(r=>[r.key,r])),next=[];
    for(const [i,v] of flatten(values).entries()){
      const key=keyOf(v,i);let record=byKey.get(key);
      if(compatible(record,v))byKey.delete(key);else record=create(v,key);
      next.push(record);
      if(record.tag==="#text"){if(record.el.textContent!==v)record.el.textContent=v;continue}
      const fresh=!record.initialized;configure(record,v);
      if(record.tag==="webview"){
        if(fresh){record.handle=createWebView({container:record.el,html:record.props.html,src:record.props.src,onMessage:value=>{if(!disposed&&record.events.onMessage)Promise.resolve(dispatch({revision,id:record.events.onMessage,kind:"onMessage",value})).catch(onError)}});if(!record.handle||typeof record.handle.close!=="function")throw Error("[interface:invalid_webview_adapter]");handles.add(record.handle)}
      }else if(!voidTags.has(record.tag)){
        record.children=reconcile(record.el,record.children,v.children??[],record.tag==="zstack");
        if(record.tag==="select"&&typeof record.props.value==="string"&&record.el.value!==record.props.value)record.el.value=record.props.value;
      }
    }
    // Remove obsolete nodes first; untouched nodes never detach.
    for(const record of byKey.values()){dispose(record);record.el.remove()}
    for(const [i,record] of next.entries()){
      const el=record.el;if(el.style)el.style.gridArea=stack?"stack":"";
      if(parent.childNodes[i]!==el)parent.insertBefore(el,parent.childNodes[i]??null);
    }
    return next;
  }
  function render(snapshot){
    if(disposed)throw Error("[interface:renderer_closed]");
    if(!Number.isSafeInteger(snapshot?.revision)||snapshot.revision<=revision)return false;
    validate(snapshot.tree,snapshot.revision);
    try{records=reconcile(root,records,snapshot.tree);revision=snapshot.revision;return true}
    catch(error){close();throw error}
  }
  function close(){if(disposed)return;disposed=true;for(const r of records)dispose(r);for(const handle of handles){try{handle.close()}catch{}}handles.clear();records=[];root.replaceChildren()}
  return Object.freeze({render,close});
}
