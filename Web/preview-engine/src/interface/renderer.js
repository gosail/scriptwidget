// Shared DOM adapter for an isolated, trusted interface presentation surface.
// The caller owns realm isolation, network controls and WebView containment.
export function createInterfaceRenderer({root, dispatch, document:doc=root?.ownerDocument, createWebView}) {
  if(!root||!doc||typeof dispatch!=="function")throw new TypeError("Missing renderer adapter");
  const tags={vstack:"div",hstack:"div",zstack:"div",scrollview:"div",text:"span",button:"button",textfield:"input",textarea:"textarea",checkbox:"input",toggle:"input",slider:"input",select:"select",option:"option",spacer:"div",divider:"hr",webview:"div"};
  let revision=0,disposed=false,release=[];
  const disposeAll=items=>{for(const f of items)try{f()}catch{}};
  function render(snapshot){
    if(disposed)throw Error("[interface:renderer_closed]");
    if(!Number.isSafeInteger(snapshot?.revision)||snapshot.revision<=revision) return false;
    const nextRelease=[];
    let count=0;
    function build(tree,depth=0){
      if(++count>4096||depth>48)throw Error("[interface:tree_limit]");
      if(tree===null)return doc.createTextNode("");
      if(typeof tree==="string")return doc.createTextNode(tree);
      if(Array.isArray(tree)){
        const group=doc.createDocumentFragment();
        for(const item of tree)group.appendChild(build(item,depth+1));
        return group;
      }
      if(!tree||typeof tree!=="object"||!Object.hasOwn(tags,tree.tag))throw Error("[interface:unsupported_tag]");
      const p=tree.props??{}, e=tree.events??{}, tag=tree.tag;
      const el=doc.createElement(tags[tag]);
      const number=(x,fallback,min,max)=>{const n=typeof x==="number"||typeof x==="string"&&/^\d+(?:\.\d+)?$/.test(x)?Number(x):NaN;return Number.isFinite(n)?Math.min(max,Math.max(min,n)):fallback};
      if(["vstack","hstack","zstack","scrollview"].includes(tag)){
        el.style.display="flex";el.style.flexDirection=tag==="hstack"?"row":"column";
        el.style.gap=number(p.spacing,0,0,128)+"px";el.style.padding=number(p.padding,0,0,128)+"px";
        el.style.minWidth="0";el.style.minHeight="0";
        if(tag==="scrollview")el.style.overflow="auto";
        if(tag==="zstack"){el.style.display="grid";el.style.gridTemplateAreas='"stack"'}
      }
      if(p.frame==="max"){el.style.width="100%";el.style.flex="1";el.style.minHeight="0"}
      if(tag==="spacer")el.style.flex="1";
      if(tag==="text"){
        el.style.whiteSpace="pre-wrap";
        const fonts={title:"1.5rem",headline:"1.125rem",caption:"0.8rem",body:"1rem"};
        if(Object.hasOwn(fonts,p.font))el.style.fontSize=fonts[p.font];
        if(["bold","semibold","medium","regular"].includes(p.fontWeight))el.style.fontWeight={bold:"700",semibold:"600",medium:"500",regular:"400"}[p.fontWeight];
      }
      if(tag==="button")el.type="button";
      if(tag==="textfield")el.type="text";
      if(tag==="checkbox"||tag==="toggle")el.type="checkbox";
      if(tag==="slider"){el.type="range";el.min=String(number(p.min,0,-1e9,1e9));el.max=String(number(p.max,100,-1e9,1e9));el.step=String(number(p.step,1,0.00001,1e9))}
      if(["textfield","textarea","select","slider","option"].includes(tag)&&["string","number"].includes(typeof p.value))el.value=String(p.value);
      if(tag==="checkbox"||tag==="toggle")el.checked=p.checked===true||p.value===true;
      if(["textfield","textarea"].includes(tag)&&typeof p.placeholder==="string")el.placeholder=p.placeholder;
      if(["textfield","textarea","checkbox","toggle","button","select","slider"].includes(tag))el.disabled=p.disabled===true;
      if(typeof p.accessibilityLabel==="string")el.setAttribute("aria-label",p.accessibilityLabel);
      if(tag==="webview"){
        // The platform adapter must create an isolated child, not inject HTML into this DOM.
        // No default iframe or srcdoc fallback: it could bypass network/permission rules.
        if(typeof createWebView!=="function")throw Error("[interface:webview_unavailable]");
        if((typeof p.html==="string")===(typeof p.src==="string"))throw Error("[interface:invalid_webview]");
        if(typeof p.src==="string"&&(!/^[A-Za-z0-9_-][A-Za-z0-9_./-]*\.html?$/i.test(p.src)||p.src.split("/").some(x=>x===".."||x==="."||!x)))throw Error("[interface:invalid_webview_source]");
        const handle=createWebView({container:el,html:p.html,src:p.src});
        if(!handle||typeof handle.close!=="function")throw Error("[interface:invalid_webview_adapter]");
        nextRelease.push(()=>handle.close());
        return el;
      }
      const child=build(tree.children??[],depth+1);
      if(tag==="zstack"){
        // Group direct children into the same grid cell.
        for(const c of Array.from(child.childNodes)){
          const cell=doc.createElement("div");cell.style.gridArea="stack";cell.appendChild(c);el.appendChild(cell);
        }
      }else if(!["textfield","checkbox","toggle","slider","divider"].includes(tag))el.appendChild(child);
      if(tag==="select"&&typeof p.value==="string")el.value=p.value;
      for(const [kind,id] of Object.entries(e)){
        const events={onClick:"click",onInput:"input",onChange:"change",onSubmit:"submit"};
        if(!Object.hasOwn(events,kind)||typeof id!=="string"||!id.startsWith(snapshot.revision+":"))throw Error("[interface:invalid_event]");
        el.addEventListener(events[kind],event=>{
          if(disposed||revision!==snapshot.revision)return;
          if(kind==="onSubmit")event.preventDefault();
          event.stopPropagation();
          let value=null;
          if(tag==="checkbox"||tag==="toggle")value=el.checked;
          else if(tag==="slider")value=Number(el.value);
          else if(["textfield","textarea","select"].includes(tag))value=el.value;
          Promise.resolve(dispatch({revision,id,kind,value})).catch(()=>{});
        });
      }
      return el;
    }
    try {
      const built=build(snapshot.tree);
      root.replaceChildren(built);
    }catch(e){disposeAll(nextRelease);throw e}
    disposeAll(release);release=nextRelease;revision=snapshot.revision;
    return true;
  }
  function close(){if(disposed)return;disposed=true;disposeAll(release);release=[];root.replaceChildren()}
  return Object.freeze({render,close});
}
