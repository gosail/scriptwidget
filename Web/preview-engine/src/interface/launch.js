// Same-realm session launcher. The host must impose an isolated realm,
// execution deadlines and termination; never evaluate untrusted code in the UI.
import { createInterfaceSession } from "./session.js";
import { normalizePackagePath } from "../packageFiles.js";

// Engine-neutral entry point: native hosts own their JS realm, deadlines,
// permission checks and renderer. No DOM, Worker or browser globals needed.
export function beginInterface({prepared, route, evaluate, evaluateImport, publish, invoke, methods=[], onError=()=>{}}) {
  if(!prepared?.ok || typeof prepared.code!=="string" || prepared.interface?.entry!=="app.jsx")throw Error("[interface:invalid_prepared]");
  if(typeof evaluate!=="function" || typeof publish!=="function")throw new TypeError("An isolated evaluator and renderer are required");
  let count=0, launchError=null;
  const session=createInterfaceSession({route,invoke,methods,onError,publish:frame=>{publish(frame);count++}});
  const loaded=new Set(), loading=new Set();
  const $import=relative=>{
    const path=normalizePackagePath(relative);
    const module=path===null?null:prepared.imports?.[path];
    if(path===null||!module?.ok||typeof evaluateImport!=="function")return false;
    if(loaded.has(path))return true;
    if(loading.has(path))throw Error("[interface:cyclic_import]");
    loading.add(path);
    try{evaluateImport(module.code);loaded.add(path);return true}finally{loading.delete(path)}
  };
  const localFiles=Object.create(null);
  for(const [path,value] of Object.entries(prepared.fileSnapshot??{})){
    if(typeof value==="string"&&normalizePackagePath(path)===path&&!path.split("/").some(part=>part.startsWith(".")||["__build","__compiled"].includes(part.toLowerCase())))localFiles[path]=value;
  }
  const readFile=path=>{const name=normalizePackagePath(path);return name!==null&&Object.hasOwn(localFiles,name)?localFiles[name]:""};
  const $file=Object.freeze({
    exists(path){const name=normalizePackagePath(path);return name!==null&&Object.hasOwn(localFiles,name)},
    read:readFile,
    readJSON(path){try{const value=JSON.parse(readFile(path));return value&&typeof value==="object"&&!Array.isArray(value)?value:{}}catch{return {}}}
  });
  const storageNames=["getString","setString","getJSON","setJSON","compareAndSetString","compareAndSetJSON","remove","keys","clear"];
  const $storage=Object.freeze(Object.fromEntries(storageNames.map(name=>[name,(...args)=>session.globals.$ui.request("storage."+name,args)])));
  const globals=Object.freeze({...session.globals,$file,$storage,$import,$error:message=>{launchError=String(message).slice(0,512);throw Error("[interface:script_error] "+launchError)}});
  const ready=(async()=>{
    try {
      await evaluate(prepared.code+"\n;return await $main();",globals);
      if(launchError!==null)throw Error("[interface:script_error] "+launchError);
      if(count===0)throw Error("[interface:missing_render]");
      return session;
    }catch(e){session.close();throw e}
  })();
  // Return the live handle synchronously so hosts can cancel startup before
  // a pending native operation or the first render has completed.
  return Object.freeze({session,ready});
}

// Browser and existing adapters retain the original Promise-based contract.
export async function launchInterface(options) {
  return await beginInterface(options).ready;
}
