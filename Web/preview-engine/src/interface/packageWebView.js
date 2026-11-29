// App-host-only embedded WebView. The enclosing native navigation delegate
// MUST deny every external navigation and popup; this is not a public-browser
// sandbox (a sandboxed iframe may still navigate itself).
export function createPackageWebView({container,html,src,files,resources={},onMessage=()=>{}}) {
  const doc=container.ownerDocument,win=doc.defaultView;
  const source=typeof html==="string"?html:files[src];
  if(typeof source!=="string"||source.length>512*1024)throw Error("[interface:webview_source]");
  const base=src?.includes("/")?src.slice(0,src.lastIndexOf("/")+1):"";
  const resolve=path=>{
    if(typeof path!=="string"||path.startsWith("/")||path.includes(":")||path.includes("\\")||/[?#]/.test(path))return null;
    return normalizePackagePath(base+path);
  };
  const template=doc.createElement("template");
  template.innerHTML=source;
  for(const el of template.content.querySelectorAll("base,meta,iframe,object,embed,frame"))el.remove();
  for(const el of template.content.querySelectorAll("script[src]")){
    const path=resolve(el.getAttribute("src")),value=path&&Object.hasOwn(files,path)?files[path]:null;
    el.removeAttribute("src");
    if(typeof value==="string")el.textContent=value;else el.remove();
  }
  for(const link of template.content.querySelectorAll("link")){
    const path=resolve(link.getAttribute("href")),value=path&&Object.hasOwn(files,path)?files[path]:null;
    if(link.rel.toLowerCase()==="stylesheet"&&typeof value==="string"){
      const style=doc.createElement("style");style.textContent=value;link.replaceWith(style);
    }else link.remove();
  }
  for(const el of template.content.querySelectorAll("[src],[href],[srcset],[action],[formaction],[poster],[ping]")){
    for(const attr of ["src","href","srcset","action","formaction","poster","ping"]){
      if(!el.hasAttribute(attr))continue;
      const value=el.getAttribute(attr);
      if(attr==="href"&&value.startsWith("#"))continue;
      const path=resolve(value);
      if((attr==="src"||attr==="poster")&&path&&Object.hasOwn(resources,path)&&/^data:(image\/(png|jpeg|gif|webp|svg\+xml)|font\/(woff2?|ttf|otf));base64,[A-Za-z0-9+/=]+$/.test(resources[path]))el.setAttribute(attr,resources[path]);
      else el.removeAttribute(attr);
    }
  }
  const frame=doc.createElement("iframe");
  frame.setAttribute("sandbox","allow-scripts");
  frame.setAttribute("title","Embedded interface");
  frame.setAttribute("referrerpolicy","no-referrer");
  Object.assign(frame.style,{width:"100%",minHeight:"240px",height:"100%",border:"0",flex:"1"});
  container.style.display="flex";container.style.flexDirection="column";container.style.minHeight="240px";
  const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'";
  frame.srcdoc='<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="'+policy+'"></head><body>'+template.innerHTML+'</body></html>';
  const receive=event=>{
    if(event.source!==frame.contentWindow||event.origin!=="null")return;
    const data=event.data;
    if(!data||typeof data!=="object"||data.type!=="scriptwidget-message")return;
    try{const payload=JSON.stringify(data.value);if(payload&&payload.length<=64*1024)onMessage(JSON.parse(payload))}catch{}
  };
  win.addEventListener("message",receive);
  container.appendChild(frame);
  return {close(){win.removeEventListener("message",receive);frame.remove()}};
}
