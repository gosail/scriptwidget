// Trusted page in an app-only WebView. User scripts run in a separate
// opaque-origin iframe/Worker. No native system APIs are granted in this shell.
export function nativeInterfaceHost(sandboxDocument) {
  const root=document.getElementById("interface");
  const status=document.getElementById("status");
  let sandbox=null,renderer=null,handle=null,epoch=0,suspended=false;
  function stop(){
    epoch++;root.inert=true;handle?.close();renderer?.close();sandbox?.destroy();
    sandbox=null;renderer=null;handle=null;
  }
  window.__swCloseInterface=stop;
  window.__swPauseInterface=()=>{suspended=true;root.inert=true;sandbox?.pauseInterface()};
  window.__swResumeInterface=()=>{suspended=false;sandbox?.resumeInterface();root.inert=!handle};
  window.__swLaunchInterface=async (files,babel,route,resources={},nativeMethods=[],initialActive=true)=>{
    stop();const current=epoch;suspended=initialActive===false;
    status.hidden=false;status.textContent="Starting…";root.inert=true;
    function fail(message){
      if(current!==epoch)return;
      stop();status.hidden=false;status.textContent=String(message).slice(0,512);
    }
    try{
      sandbox=createPreviewSandbox({sandboxDocument,assetTexts:{babel,supportScripts:{}},container:document.body});
      if(suspended)sandbox.pauseInterface();
      renderer=createInterfaceRenderer({root,dispatch:event=>!suspended?(handle?.dispatch(event)??false):false,
        onError:error=>fail(error?.message??error),
        createWebView:options=>createPackageWebView({...options,files,resources})});
      const rpc=Object.create(null);
      const bridge=window.webkit?.messageHandlers?.interfaceHost;
      if(bridge&&Array.isArray(nativeMethods)){
        for(const method of nativeMethods){
          if(typeof method!=="string"||!(/^(ui\.(close|url|reloadWidget)|storage\.(getString|setString|getJSON|setJSON|compareAndSetString|compareAndSetJSON|remove|keys|clear))$/.test(method)))continue;
          rpc[method]=async(args,{signal})=>{
            if(signal.aborted||suspended||current!==epoch)throw Error("[interface:cancelled]");
            const value=await bridge.postMessage({method,args});
            if(signal.aborted||suspended||current!==epoch)throw Error("[interface:cancelled]");
            return value;
          };
        }
      }
      const opened=await sandbox.openInterface({files,route,rpc,onFrame:frame=>{if(current===epoch)renderer.render(frame)},onNotice:message=>{if(current===epoch){status.hidden=false;status.textContent=message}},onError:fail});
      if(current!==epoch){opened.close();return false}
      handle=opened;root.inert=suspended;status.hidden=true;return true;
    }catch(error){fail(error?.message??error);return false}
  };
}
