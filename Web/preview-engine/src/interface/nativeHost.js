// Trusted page in an app-only WebView. User scripts run in a separate
// opaque-origin iframe/Worker. No native system APIs are granted in this shell.
export function nativeInterfaceHost(sandboxDocument) {
  const root=document.getElementById("interface");
  const status=document.getElementById("status");
  let sandbox=null,renderer=null,handle=null,epoch=0;
  function stop(){
    epoch++;handle?.close();renderer?.close();sandbox?.destroy();
    sandbox=null;renderer=null;handle=null;
  }
  window.__swCloseInterface=stop;
  window.__swPauseInterface=()=>handle?.pause();
  window.__swResumeInterface=()=>handle?.resume();
  window.__swLaunchInterface=async (files,babel,route,resources={},nativeMethods=[])=>{
    stop();const current=epoch;
    status.hidden=false;status.textContent="Starting…";root.inert=true;
    function fail(message){
      if(current!==epoch)return;
      stop();status.hidden=false;status.textContent=String(message).slice(0,512);
    }
    try{
      sandbox=createPreviewSandbox({sandboxDocument,assetTexts:{babel,supportScripts:{}},container:document.body});
      renderer=createInterfaceRenderer({root,dispatch:event=>handle?.dispatch(event)??false,
        onError:error=>fail(error?.message??error),
        createWebView:options=>createPackageWebView({...options,files,resources})});
      const rpc=Object.create(null);
      const bridge=window.webkit?.messageHandlers?.interfaceHost;
      if(bridge&&Array.isArray(nativeMethods)){
        for(const method of nativeMethods){
          if(typeof method!=="string"||!(/^(ui\.(close|url|reloadWidget)|storage\.(getString|setString|getJSON|setJSON|compareAndSetString|compareAndSetJSON|remove|keys|clear))$/.test(method)))continue;
          rpc[method]=async(args,{signal})=>{
            if(signal.aborted||current!==epoch)throw Error("[interface:cancelled]");
            const value=await bridge.postMessage({method,args});
            if(signal.aborted||current!==epoch)throw Error("[interface:cancelled]");
            return value;
          };
        }
      }
      const opened=await sandbox.openInterface({files,route,rpc,onFrame:frame=>{if(current===epoch)renderer.render(frame)},onNotice:message=>{status.hidden=false;status.textContent=message},onError:fail});
      if(current!==epoch){opened.close();return false}
      handle=opened;root.inert=false;status.hidden=true;return true;
    }catch(error){fail(error?.message??error);return false}
  };
}
