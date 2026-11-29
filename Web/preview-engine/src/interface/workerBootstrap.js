// Preview-only worker inside an opaque-origin frame with no network or native grants.
export function interfaceWorkerBootstrap(launch, scope=self) {
  const post=scope.postMessage.bind(scope);
  const listen=scope.addEventListener.bind(scope);
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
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
          evaluate:(code,globals)=>new AsyncFunction(...Object.keys(globals),code)(...Object.values(globals)),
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
