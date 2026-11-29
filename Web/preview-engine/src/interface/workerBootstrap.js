// Preview-only worker inside an opaque-origin frame with no network or native grants.
export function interfaceWorkerBootstrap(launch, scope=self) {
  const post=scope.postMessage.bind(scope);
  const listen=scope.addEventListener.bind(scope);
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
  const load=typeof scope.importScripts==="function"?scope.importScripts.bind(scope):null;
  const createURL=load?scope.URL.createObjectURL.bind(scope.URL):null;
  const revokeURL=load?scope.URL.revokeObjectURL.bind(scope.URL):null;
  const BlobNative=scope.Blob;
  function evaluateClassic(code){
    if(!load)throw Error("[interface:import_unavailable]");
    const url=createURL(new BlobNative([code],{type:"text/javascript"}));
    try{load(url)}finally{revokeURL(url)}
  }
  let session=null, started=false, closed=false;
  const send=value=>post(JSON.stringify(value));
  const fail=()=>{if(!closed){closed=true;session?.close();send({type:"error",message:"Interface execution failed."})}};
  listen("message",async event=>{
    if(closed)return;
    const m=event.data;
    if(!m||typeof m!=="object")return;
    if(m.type==="ping"){send({type:"pong"});return}
    if(m.type==="start"&&!started){
      started=true;
      // Defense in depth; the opaque frame and CSP are the browser boundary.
      for(const key of ["postMessage","importScripts","fetch","XMLHttpRequest","WebSocket","EventSource","indexedDB","caches","Worker","SharedWorker","BroadcastChannel","MessageChannel","setTimeout","setInterval","close"]){
        try{Object.defineProperty(scope,key,{value:undefined,writable:false,configurable:false})}catch{}
      }
      try{
        session=await launch({prepared:m.prepared,route:m.route,
          evaluate:(code,globals)=>{
            // A dedicated worker owns the global scope. Classic imports use
            // exactly the original runtime's synchronous script evaluation model.
            if(load)for(const [key,value] of Object.entries(globals))Object.defineProperty(scope,key,{value,writable:false,configurable:false});
            return new AsyncFunction(...Object.keys(globals),code)(...Object.values(globals));
          },
          evaluateImport:load?evaluateClassic:undefined,
          publish:frame=>send({type:"frame",frame}),methods:[],
          invoke:async()=>{throw Error("[unsupported_platform]")},onError:fail});
        if(!closed)send({type:"ready"});
      }catch{fail()}
      return;
    }
    if(!session)return;
    if(m.type==="event"&&typeof m.id==="string"){
      try{send({type:"event-result",id:m.id,accepted:await session.dispatch(m.event)})}catch{fail()}
    }
    if(m.type==="close"){closed=true;await session.close();send({type:"closed"})}
  });
}
