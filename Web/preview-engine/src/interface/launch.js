// Same-realm session launcher. The host must impose an isolated realm,
// execution deadlines and termination; never evaluate untrusted code in the UI.
import { createInterfaceSession } from "./session.js";
import { normalizePackagePath } from "../packageFiles.js";
import { copyJSON, boundedUTF8Length } from "./payload.js";

// This capability is issued only by trusted editor hosts. The mock adapter
// never forwards a request, even if a caller accidentally supplies real grants.
function previewAdapter() {
  const store=new Map();
  const arity={getString:1,getJSON:1,setString:2,setJSON:2,compareAndSetString:3,compareAndSetJSON:3,remove:1,keys:0,clear:0};
  // Deliberately fixed synthetic time: no real health readings or personal
  // calendar data are copied into an editor realm.
  const start="2000-01-01T00:00:00.000Z",end="2000-01-01T12:00:00.000Z";
  const reading=(value,unit,instant=false)=>({value,unit,hasSamples:true,start:instant?end:start,end,source:"preview"});
  const fixtures={
    "calendar.authorizationStatus":"authorized",
    "calendar.calendars":[{id:"preview-calendar",title:"Sample calendar"}],
    "calendar.events":{status:"empty",items:[],source:"preview",stale:false,truncated:false},
    "reminders.authorizationStatus":"authorized",
    "reminders.lists":[{id:"preview-list",title:"Sample reminders"}],
    "reminders.items":{status:"empty",items:[],source:"preview",stale:false,truncated:false},
    "contacts.selected":[{id:"preview-contact",name:"Sample contact",organization:"",phones:[],emails:[]}],
    "notifications.status":{authorization:"authorized"},
    "notifications.pending":[],
    "health.authorizationStatus":"notDisclosed",
    "health.stepCountToday":reading(4200,"count"),
    "health.activeEnergyToday":reading(240,"kcal"),
    "health.heartRateLatest":reading(68,"bpm",true)
  };
  const allowed=[...Object.keys(arity).map(name=>"storage."+name),...Object.keys(fixtures),"health.dailyStatistics"];
  const invalid=()=>{throw Error("[interface:invalid_arguments]")};
  const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==="object"?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
  function invoke(method,args) {
    if(method==="health.dailyStatistics"){
      const metrics={steps:[4200,"count","sum"],activeEnergy:[240,"kcal","sum"],walkingDistance:[3000,"m","sum"],water:[1200,"mL","sum"],bodyMass:[65,"kg","average"],heartRate:[68,"count/min","average"]};
      if(!args||typeof args!=="object"||Array.isArray(args)||Object.keys(args).some(k=>!["metric","days"].includes(k))||!Object.hasOwn(metrics,args.metric))invalid();
      const days=args.days??7;if(!Number.isInteger(days)||days<1||days>31)invalid();
      const [value,unit,aggregation]=metrics[args.metric];
      return {metric:args.metric,unit,aggregation,timeZone:"UTC",source:"preview",items:Array.from({length:days},(_,i)=>({date:new Date(Date.UTC(2000,0,1+i-days+1)).toISOString().slice(0,10),value:aggregation==="average"?value:value+i*10,hasSamples:true}))};
    }
    if(Object.hasOwn(fixtures,method)){
      if(args!==null&&(!["calendar.events","reminders.items"].includes(method)||typeof args!=="object"||Array.isArray(args)))invalid();
      return copyJSON(fixtures[method]);
    }
    const name=method.slice(8);
    if(!method.startsWith("storage.")||!Object.hasOwn(arity,name)||!Array.isArray(args)||args.length!==arity[name])invalid();
    if(name==="keys")return [...store.keys()].sort();
    if(name==="clear"){store.clear();return true}
    const key=args[0];
    if(typeof key!=="string"||!key||boundedUTF8Length(key,256,"invalid_key")>256)invalid();
    if(name==="remove"){store.delete(key);return true}
    const kind=name.endsWith("JSON")?"j":"s", previous=store.get(key);
    const value=previous?.kind===kind?previous.value:kind==="j"?"{}":"";
    if(name.startsWith("get"))return kind==="j"?JSON.parse(value):value;
    const encode=v=>{
      if(kind==="s"?typeof v!=="string":!v||typeof v!=="object"||Array.isArray(v))invalid();
      const encoded=kind==="s"?v:JSON.stringify(canonical(v));
      boundedUTF8Length(encoded,64*1024,"storage_limit");return encoded;
    };
    const cas=name.startsWith("compare");
    if(cas){
      const expected=encode(args[1]);
      // Production CAS treats an existing key of another storage type as
      // a conflict, not a missing key. Preserve that rule in draft previews.
      if((previous&&previous.kind!==kind)||expected!==value)return false;
    }
    const next=encode(args[cas?2:1]);
    let bytes=0;
    for(const [k,v] of store)if(k!==key)bytes+=boundedUTF8Length(k,256)+boundedUTF8Length(v.value,64*1024);
    bytes+=boundedUTF8Length(key,256)+boundedUTF8Length(next,64*1024);
    if(bytes>256*1024||(!store.has(key)&&store.size>=128))throw Error("[interface:storage_limit]");
    store.set(key,{kind,value:next});return true;
  }
  return {methods:allowed,invoke,clear:()=>store.clear()};
}

// Engine-neutral entry point: native hosts own their JS realm, deadlines,
// permission checks and renderer. No DOM, Worker or browser globals needed.
export function beginInterface({prepared, route, evaluate, evaluateImport, publish, invoke, methods=[], onError=()=>{}}) {
  if(!prepared?.ok || typeof prepared.code!=="string" || prepared.interface?.entry!=="app.jsx")throw Error("[interface:invalid_prepared]");
  if(typeof evaluate!=="function" || typeof publish!=="function")throw new TypeError("An isolated evaluator and renderer are required");
  let count=0, launchError=null;
  const preview=methods.includes("preview.local")?previewAdapter():null;
  if(preview){methods=preview.methods;invoke=preview.invoke;}
  // Trusted native launchers may supply initial system/device snapshots.
  // Never invent values or derive native authority from a package manifest.
  const infoFields={
    system:["appInfo","locale","preferredLanguages","timeZone","is24HourClock","calendarInfo","systemUptime","memory","thermalState","lowPowerMode","brightness","reduceMotionEnabled","platform","hostName","processName","osVersionString","processorCount","activeProcessorCount"],
    device:["screen","language","model","name","battery","systemVersion","isdarkmode","totalDiskSpace","freeDiskSpace"]
  };
  const info=Object.create(null), infoCapabilities=[];
  for(const [group,fields] of Object.entries(infoFields)){
    info[group]=Object.create(null);
    const supplied=preview?null:prepared.hostInfo?.[group];
    if(!supplied||typeof supplied!=="object"||Array.isArray(supplied))continue;
    for(const field of fields){
      if(!Object.hasOwn(supplied,field))continue;
      info[group][field]=copyJSON(supplied[field]);
      infoCapabilities.push(group+"."+field);
    }
  }
  const session=createInterfaceSession({route,invoke,methods,onError,localCapabilities:["file.exists","file.read","file.readJSON","file.list","file.isDirectory",...infoCapabilities],publish:frame=>{publish(frame);count++}});
  if(preview)session.whenClosed.then(preview.clear);
  const loaded=new Set(), loading=new Set();
  // Apply the same path policy to imports and snapshot resources, even when
  // the native compiler supplied the prepared data instead of prepareInterface.
  const publicPath=path=>path!==null&&!path.split("/").some(part=>part.startsWith(".")||["__build","__compiled"].includes(part.toLowerCase()));
  const modules=Object.create(null);
  for(const [path,module] of Object.entries(prepared.imports??{})){
    if(normalizePackagePath(path)===path&&publicPath(path)&&/\.(jsx?|mjs)$/i.test(path)&&path.toLowerCase()!=="app.jsx"&&module?.ok===true&&typeof module.code==="string")modules[path]=module.code;
  }
  const $import=relative=>{
    if(!session.isOpen())throw Error("[interface:closed]");
    if(!session.isActive())throw Error("[interface:paused]");
    const path=normalizePackagePath(relative);
    if(!publicPath(path)||!Object.hasOwn(modules,path)||typeof evaluateImport!=="function")return false;
    if(loaded.has(path))return true;
    if(loading.has(path))throw Error("[interface:cyclic_import]");
    loading.add(path);
    try{evaluateImport(modules[path]);loaded.add(path);return true}finally{loading.delete(path)}
  };
  const localFiles=Object.create(null);
  for(const [path,value] of Object.entries(prepared.fileSnapshot??{})){
    if(typeof value==="string"&&normalizePackagePath(path)===path&&publicPath(path))localFiles[path]=value;
  }
  // All synchronous file operations are over the captured package only.
  // No platform filesystem traversal, mutation or generic native access.
  const requireFiles=()=>{if(!session.isOpen())throw Error("[interface:closed]");if(!session.isActive())throw Error("[interface:paused]")};
  const fileNames=Object.keys(localFiles).sort();
  const directories=new Map([["",new Set()]]);
  for(const file of fileNames){
    const parts=file.split("/");
    for(let i=0;i<parts.length;i++){
      const parent=parts.slice(0,i).join("/");
      if(!directories.has(parent))directories.set(parent,new Set());
      directories.get(parent).add(parts[i]);
    }
  }
  const directoryName=path=>path===""||path==="."?"":normalizePackagePath(path);
  const readFile=path=>{requireFiles();const name=normalizePackagePath(path);return name!==null&&Object.hasOwn(localFiles,name)?localFiles[name]:""};
  const $file=Object.freeze({
    exists(path){requireFiles();const name=normalizePackagePath(path);return name!==null&&Object.hasOwn(localFiles,name)},
    read:readFile,
    readJSON(path){const text=readFile(path);try{const value=JSON.parse(text);return value&&typeof value==="object"&&!Array.isArray(value)?value:{}}catch{return {}}},
    list(path=""){requireFiles();const name=directoryName(path);return name===null?[]:[...(directories.get(name)??[])].sort()},
    isDirectory(path=""){requireFiles();const name=directoryName(path);return name!==null&&directories.has(name)}
  });
  const storageNames=["getString","setString","getJSON","setJSON","compareAndSetString","compareAndSetJSON","remove","keys","clear"];
  const $storage=Object.freeze(Object.fromEntries(storageNames.map(name=>[name,(...args)=>session.globals.$ui.request("storage."+name,args)])));
  // Match Widget fetch's text/base64 and metadata result shapes. The host
  // still owns every network permission, redirect and transport decision.
  const httpRequest=async(method,url,params,metadata=false)=>{
    if(typeof url!=="string"||!url||url.length>8192)throw Error("[interface:invalid_arguments]");
    const options=copyJSON(params??{});
    if(!options||typeof options!=="object"||Array.isArray(options))throw Error("[interface:invalid_arguments]");
    const job={url,method,metadata,base64:options.responseType==="base64"};
    if(options.headers!==undefined){
      if(!options.headers||typeof options.headers!=="object"||Array.isArray(options.headers)||Object.keys(options.headers).length>64||
        Object.entries(options.headers).some(([name,value])=>!name||name.length>128||typeof value!=="string"||value.length>8192))throw Error("[interface:invalid_arguments]");
      job.headers=options.headers;
    }
    const timeout=options.timeoutInterval??options.timeout;
    if(timeout!==undefined){
      if(typeof timeout!=="number"||!Number.isFinite(timeout)||timeout<=0)throw Error("[interface:invalid_arguments]");
      job.timeout=timeout;
    }
    if(options.body!==undefined){
      if(typeof options.body==="string")job.body=options.body;
      else{job.body=JSON.stringify(options.body);job.jsonBody=true}
    }
    return session.globals.$ui.request("http.request",job);
  };
  const $http=Object.freeze({
    isAvailable:()=>session.globals.$ui.isAvailable("http.request"),
    get:(url,params)=>httpRequest("GET",url,params),
    getResponse:(url,params)=>httpRequest("GET",url,params,true),
    post:(url,params)=>httpRequest("POST",url,params),
    put:(url,params)=>httpRequest("PUT",url,params),
    patch:(url,params)=>httpRequest("PATCH",url,params),
    delete:(url,params)=>httpRequest("DELETE",url,params)
  });
  const fetch=$http.get;
  const dataService=(group,readNames,writeNames)=>{
    const request=(name,args=null)=>session.globals.$ui.request(group+"."+name,args);
    const available=()=>session.globals.$ui.isAvailable(group+".authorizationStatus");
    return Object.freeze({
      isAvailable:available,
      authorizationStatus:async()=>available()?request("authorizationStatus"):"unavailable",
      requestAuthorization:()=>request("requestAuthorization"),
      ...Object.fromEntries(readNames.map(name=>[name,(options=null)=>request(name,options)])),
      ...Object.fromEntries(writeNames.map(name=>[name,options=>request(name,options)]))
    });
  };
  const $calendar=dataService("calendar",["calendars","events"],["create","update","delete"]);
  const $reminders=dataService("reminders",["lists","items"],["create","update","setCompleted","delete"]);
  const $photos=dataService("photos",["items"],[]);
  const $music=dataService("music",["current"],[]);
  const $location=dataService("location",["current","isAuthorizedForWidgetUpdates"],[]);
  const $health=dataService("health",["stepCountToday","activeEnergyToday","heartRateLatest","sleepSummary","activitySummary","workouts","dailyStatistics"],[]);
  const $contacts=Object.freeze({
    isAvailable:()=>session.globals.$ui.isAvailable("contacts.selected"),
    selected:()=>session.globals.$ui.request("contacts.selected")
  });
  const $weather=Object.freeze({
    isAvailable:()=>session.globals.$ui.isAvailable("weather.forecast"),
    forecast:options=>session.globals.$ui.request("weather.forecast",options)
  });
  const $notifications=Object.freeze({
    isAvailable:()=>session.globals.$ui.isAvailable("notifications.status"),
    status:()=>session.globals.$ui.request("notifications.status"),
    pending:()=>session.globals.$ui.request("notifications.pending"),
    schedule:options=>session.globals.$ui.request("notifications.schedule",options),
    cancel:key=>session.globals.$ui.request("notifications.cancel",key)
  });
  const infoService=group=>Object.freeze({
    isAvailable:()=>session.isActive()&&Object.keys(info[group]).length>0,
    ...Object.fromEntries(infoFields[group].map(field=>[field,()=>{
      if(!session.isOpen())throw Error("[interface:closed]");
      if(!session.isActive())throw Error("[interface:paused]");
      if(!Object.hasOwn(info[group],field))throw Error("[interface:unsupported_platform]");
      return copyJSON(info[group][field]);
    }]))
  });
  const $system=infoService("system"),$device=infoService("device");
  const globals=Object.freeze({...session.globals,$file,$storage,$import,$http,fetch,$fetch:fetch,$calendar,$reminders,$photos,$music,$location,$health,$contacts,$notifications,$weather,$system,$device,$error:message=>{launchError=String(message).slice(0,512);throw Error("[interface:script_error] "+launchError)}});
  const evaluation=(async()=>{
    await evaluate(prepared.code+"\n;return await $main();",globals);
    if(!session.isOpen())throw Error("[interface:closed]");
    if(launchError!==null)throw Error("[interface:script_error] "+launchError);
    if(count===0)throw Error("[interface:missing_render]");
    return session;
  })();
  // An evaluator can remain pending even after cancellation. Never let a
  // closed startup wait indefinitely or become ready after its first frame.
  const ready=Promise.race([evaluation,session.whenClosed.then(()=>{throw Error("[interface:closed]")})])
    .catch(error=>{session.close();throw error});
  // Return the live handle synchronously so hosts can cancel startup before
  // a pending native operation or the first render has completed.
  return Object.freeze({session,ready});
}

// Browser and existing adapters retain the original Promise-based contract.
export async function launchInterface(options) {
  return await beginInterface(options).ready;
}
