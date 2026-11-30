// QuickJS hosts expose two raw engine functions only during trusted boot.
// The UI host must separately check installation identity, per-turn deadlines,
// platform grants, cancellation and RPC argument types. No generic native calls.
import { createNativeInterfaceDriver } from "./nativeDriver.js";
import { boundedUTF8Length } from "./payload.js";

export function installQuickJSInterface(global) {
  "use strict";
  const native=global.__swNative, evaluateGlobal=global.__swEvaluate;
  if(typeof native!=="function"||typeof evaluateGlobal!=="function")throw Error("[interface:missing_engine_bridge]");
  delete global.__swNative;
  delete global.__swEvaluate;
  if(global.__swNative!==undefined||global.__swEvaluate!==undefined)throw Error("[interface:bridge_exposed]");
  const parse=JSON.parse, stringify=JSON.stringify;
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
  const pending=new Map();
  let driver=null,secret=null,rpcID=0,closed=false;
  const send=(op,json)=>native("interface."+op,json);
  const cancel=()=>{for(const entry of pending.values())entry.reject(Error("[interface:cancelled]"));pending.clear()};
  function invoke(method,args){
    if(closed||pending.size>=16)throw Error("[interface:bridge_busy]");
    const id=++rpcID;
    return new Promise((resolve,reject)=>{
      pending.set(id,{resolve,reject});
      try{
        const response=send("invoke",stringify({id,method,args}));
        if(response!==null&&response!==undefined){
          pending.delete(id);resolve(response);
        }
      }catch(e){pending.delete(id);reject(e)}
    });
  }
  function boot(token,methodsJSON){
    if(secret!==null||typeof token!=="string"||!(/^[0-9a-f]{32,128}$/).test(token))throw Error("[interface:invalid_boot]");
    boundedUTF8Length(methodsJSON,8192);
    const methods=parse(methodsJSON);
    if(!Array.isArray(methods))throw Error("[interface:invalid_boot]");
    secret=token;
    delete global.__swInterfaceBoot;
    driver=createNativeInterfaceDriver({
      evaluate:(code,globals)=>{
        for(const [key,value] of Object.entries(globals))Object.defineProperty(global,key,{value,writable:false,configurable:false});
        return new AsyncFunction(...Object.keys(globals),code)(...Object.values(globals));
      },
      evaluateImport:code=>evaluateGlobal(code,"interface-import.js"),
      publish:frame=>send("frame",frame),
      invoke,methods,
      onError:error=>{closed=true;cancel();send("error",String(error).slice(0,512))}
    });
    return "1";
  }
  function command(token,kind,first,second){
    // Never authorize based on a globally visible driver name alone.
    if(secret===null||token!==secret||closed)return "0";
    if(kind==="resolve"){
      const id=Number(first),entry=pending.get(id);
      if(!entry||!Number.isSafeInteger(id))return "0";
      pending.delete(id);
      try{boundedUTF8Length(second,512*1024);entry.resolve(second)}
      catch(e){entry.reject(e)}
      return "1";
    }
    if(kind==="close"){closed=true;cancel();driver.close();return "1"}
    if(!["start","dispatch","pause","resume"].includes(kind))return "0";
    const complete=(ok,detail)=>send("complete",stringify({kind,ok,detail:String(detail??"").slice(0,512)}));
    if(kind==="start")driver.start(first,second,complete);
    else if(kind==="dispatch")driver.dispatch(first,complete);
    else driver[kind](complete);
    return "1";
  }
  Object.defineProperty(global,"__swInterfaceBoot",{value:boot,writable:false,configurable:true});
  Object.defineProperty(global,"__swInterfaceCommand",{value:command,writable:false,configurable:false});
}
