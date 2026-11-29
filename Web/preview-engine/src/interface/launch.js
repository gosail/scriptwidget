// Same-realm session launcher. The host must impose an isolated realm,
// execution deadlines and termination; never evaluate untrusted code in the UI.
import { createInterfaceSession } from "./session.js";

export async function launchInterface({prepared, route, evaluate, publish, invoke, methods=[], onError=()=>{}}) {
  if(!prepared?.ok || typeof prepared.code!=="string" || prepared.interface?.entry!=="app.jsx")throw Error("[interface:invalid_prepared]");
  if(typeof evaluate!=="function" || typeof publish!=="function")throw new TypeError("An isolated evaluator and renderer are required");
  let count=0, launchError=null;
  const session=createInterfaceSession({route,invoke,methods,onError,publish:frame=>{publish(frame);count++}});
  const globals=Object.freeze({...session.globals,$error:message=>{launchError=String(message).slice(0,512);throw Error("[interface:script_error] "+launchError)}});
  try {
    await evaluate(prepared.code+"\n;return await $main();",globals);
    if(launchError!==null)throw Error("[interface:script_error] "+launchError);
    if(count===0)throw Error("[interface:missing_render]");
    return session;
  }catch(e){session.close();throw e}
}
