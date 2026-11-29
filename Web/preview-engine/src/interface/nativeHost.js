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
  window.__swLaunchInterface=async (files,babel,route,resources={})=>{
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
      const opened=await sandbox.openInterface({files,route,onFrame:frame=>{if(current===epoch)renderer.render(frame)},onError:fail});
      if(current!==epoch){opened.close();return false}
      handle=opened;root.inert=false;status.hidden=true;return true;
    }catch(error){fail(error?.message??error);return false}
  };
}
