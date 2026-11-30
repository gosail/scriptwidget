// Adapter for native JavaScript engines. The host owns the guarded evaluator,
// serial engine queue, operation deadlines, permission checks and native UI.
// All cross-engine payloads are JSON strings; callbacks and JS handles remain
// within the engine. This adapter never uses DOM or browser services.
import { beginInterface } from "./launch.js";
import { copyJSON, boundedUTF8Length } from "./payload.js";

export function createNativeInterfaceDriver({evaluate,evaluateImport,publish,invoke,methods=[],onError=()=>{}}) {
  if([evaluate,publish,invoke,onError].some(fn=>typeof fn!=="function"))throw TypeError("Missing native interface adapter");
  let phase="idle",session=null,generation=0,busy=false;
  const granted=[...new Set(methods.filter(m=>typeof m==="string"&&/^[a-z][A-Za-z0-9.]{0,63}$/.test(m)))].slice(0,64);
  const message=e=>String(e?.message??e??"Interface failed").slice(0,512);
  const error=e=>{if(phase!=="closed"){close();onError(message(e))}};
  const finish=(callback,ok,detail="")=>{if(typeof callback==="function")callback(ok,detail)};
  function close(){
    if(phase==="closed")return;
    phase="closed";generation++;busy=false;
    const old=session;session=null;old?.close();
  }
  function start(preparedJSON,routeJSON,complete){
    if(phase!=="idle"){finish(complete,false,"[interface:already_started]");return}
    phase="starting";const epoch=++generation;
    try{
      boundedUTF8Length(preparedJSON,32*1024*1024);
      boundedUTF8Length(routeJSON,8192);
      const prepared=JSON.parse(preparedJSON),route=JSON.parse(routeJSON);
      const handle=beginInterface({prepared,route,evaluate,evaluateImport,methods:granted,
        publish:frame=>{if(generation===epoch&&["starting","ready","resuming"].includes(phase))publish(JSON.stringify(frame))},
        invoke:async(method,args)=>{
          if(generation!==epoch||!["starting","ready","resuming"].includes(phase))throw Error("[interface:cancelled]");
          const response=await invoke(method,JSON.stringify(copyJSON(args)));
          boundedUTF8Length(response,512*1024);
          const result=JSON.parse(response);
          if(result?.ok!==true)throw Error(message(result?.error??"[interface:bridge_denied]"));
          return copyJSON(result.value??null);
        },onError:error});
      session=handle.session;
      // User code can synchronously trigger host closure during startup.
      if(generation!==epoch){session.close();session=null}
      handle.ready.then(()=>{
        if(generation!==epoch){finish(complete,false,"[interface:cancelled]");return}
        if(!session?.isQuiescent()){
          close();finish(complete,false,"[interface:detached_rpc]");return;
        }
        phase="ready";finish(complete,true)
      },e=>{const current=generation===epoch;if(current)close();finish(complete,false,current?message(e):"[interface:cancelled]")});
    }catch(e){close();finish(complete,false,message(e))}
  }
  function dispatch(eventJSON,complete){
    if(phase!=="ready"||busy||!session){finish(complete,false);return}
    const epoch=generation;busy=true;
    try{
      boundedUTF8Length(eventJSON,64*1024);
      const event=copyJSON(JSON.parse(eventJSON));
      session.dispatch(event).then(accepted=>{
        if(generation===epoch&&phase==="ready"&&!session?.isQuiescent()){
          close();finish(complete,false,"[interface:detached_rpc]");return;
        }
        busy=false;finish(complete,generation===epoch&&phase==="ready"&&accepted===true);
      },e=>{busy=false;finish(complete,false,message(e));error(e)});
    }catch(e){busy=false;finish(complete,false,message(e))}
  }
  // Only an idle session (including lifecycle callbacks) can be retained
  // safely. Hosts must terminate an in-flight realm instead of granting a
  // new turn to stale continuations.
  function transition(from,during,to,action,complete){
    if(phase!==from||busy||!session||!session.isQuiescent()){finish(complete,false,"[interface:busy]");return}
    const epoch=generation;phase=during;busy=true;
    Promise.resolve().then(()=>{if(generation!==epoch)throw Error("[interface:cancelled]");return session[action]()}).then(()=>{
      if(generation!==epoch){finish(complete,false,"[interface:cancelled]");return}
      if(!session?.isQuiescent()){
        close();finish(complete,false,"[interface:detached_rpc]");return;
      }
      busy=false;phase=to;finish(complete,true);
    },e=>{if(generation===epoch){close();onError(message(e))}finish(complete,false,message(e))});
  }
  function pause(complete){transition("ready","pausing","paused","pause",complete)}
  function resume(complete){transition("paused","resuming","ready","resume",complete)}
  return Object.freeze({start,dispatch,pause,resume,close});
}
