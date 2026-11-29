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
  let session=null, started=false, closed=false, paused=false, rpcSequence=0;
  const pendingRPC=new Map();
  function cancelRPC(){for(const {reject} of pendingRPC.values())reject(Error("[interface:cancelled]"));pendingRPC.clear()}
  const send=value=>post(JSON.stringify(value));
  const fail=error=>{if(!closed){closed=true;cancelRPC();session?.close();send({type:"error",message:String(error?.message??"Interface execution failed.").slice(0,512)})}};
  function invoke(method,args){
    if(closed||paused)return Promise.reject(Error("[interface:cancelled]"));
    if(pendingRPC.size>=16)return Promise.reject(Error("[interface:bridge_busy]"));
    const id="rpc-"+(++rpcSequence);
    return new Promise((resolve,reject)=>{pendingRPC.set(id,{resolve,reject});try{send({type:"rpc",id,method,args})}catch(error){pendingRPC.delete(id);reject(error)}});
  }
  listen("message",async event=>{
    if(closed)return;
    const m=event.data;
    if(!m||typeof m!=="object")return;
    if(m.type==="ping"){send({type:"pong"});return}
    if(m.type==="rpc-result"){
      const item=pendingRPC.get(m.id);if(!item)return;
      pendingRPC.delete(m.id);if(m.ok===true)item.resolve(m.value??null);else item.reject(Error(String(m.error??"[interface:bridge_error]").slice(0,512)));
      return;
    }
    if(m.type==="close"){
      closed=true;cancelRPC();
      try{await session?.close()}finally{send({type:"closed"})}
      return;
    }
    if(m.type==="pause"){if(!paused){paused=true;session?.pause();cancelRPC()}return}
    if(m.type==="resume"){if(paused){paused=false;session?.resume()}return}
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
          publish:frame=>{if(!closed)send({type:"frame",frame})},methods:Array.isArray(m.methods)?m.methods:[],
          invoke,onError:fail});
        if(closed){await session.close();return}
        if(paused)session.pause();
        send({type:"ready"});
      }catch(error){fail(error)}
      return;
    }
    if(!session)return;
    if(m.type==="event"&&typeof m.id==="string"){
      try{const accepted=!paused&&await session.dispatch(m.event);if(!closed)send({type:"event-result",id:m.id,accepted})}catch(error){fail(error)}
    }
  });
}
