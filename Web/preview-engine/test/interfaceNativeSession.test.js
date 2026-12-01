import test from "node:test";
import { beginInterface } from "../src/interface/launch.js";
import { createNativeInterfaceDriver } from "../src/interface/nativeDriver.js";

test("native engine adapter starts and dispatches without browser globals",async()=>{
  const frames=[];
  const evaluate=(code,globals)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(globals),code)(...Object.values(globals));
  const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:'async function $main(){let n=0;const draw=()=>$render($element.createElement("button",{onClick:()=>{n++;draw()}},[n]));draw()}'},
    evaluate,publish:frame=>frames.push(frame),invoke:async()=>null});
  if(await ready!==session)throw Error("wrong session");
  const first=frames[0];if(first.tree.children[0]!=="0")throw Error("wrong initial tree");
  if(!await session.dispatch({revision:first.revision,id:first.tree.events.onClick,kind:"onClick"}))throw Error("dispatch rejected");
  if(frames[1].tree.children[0]!=="1")throw Error("state not persistent");
  await session.close();
});

test("native engine adapter can cancel pending startup before ready",async()=>{
  const frames=[];
  const evaluate=(code,globals)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(globals),code)(...Object.values(globals));
  const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:'async function $main(){await $storage.getString("key");$render("late")}'},
    evaluate,publish:frame=>frames.push(frame),methods:["storage.getString"],invoke:()=>new Promise(()=>{})});
  const rejected=ready.then(()=>false,()=>true);
  await session.close();
  if(!await rejected||frames.length!==0)throw Error("late startup frame accepted");
});

test("native driver uses JSON frames and keeps persistent handlers across actions",async()=>{
  const frames=[],calls=[];
  const evaluate=(code,globals)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(globals),code)(...Object.values(globals));
  const driver=createNativeInterfaceDriver({evaluate,publish:json=>frames.push(JSON.parse(json)),methods:["storage.getString"],
    invoke:(method,args)=>{calls.push([method,JSON.parse(args)]);return JSON.stringify({ok:true,value:"shared"})}});
  const prepared={ok:true,interface:{entry:"app.jsx"},code:'async function $main(){let n=0;const name=await $storage.getString("k");const draw=()=>$render($element.createElement("button",{onClick:()=>{n++;draw()}},[name,n]));draw()}'};
  const ready=await new Promise(resolve=>driver.start(JSON.stringify(prepared),'{}',resolve));
  if(!ready||frames[0].tree.children.join(",")!=="shared,0"||calls[0][1][0]!=="k")throw Error("native startup failed");
  const first=frames[0],event=JSON.stringify({revision:first.revision,id:first.tree.events.onClick,kind:"onClick"});
  if(!await new Promise(resolve=>driver.dispatch(event,resolve)))throw Error("native dispatch failed");
  if(frames[1].tree.children.join(",")!=="shared,1")throw Error("native state lost");
  driver.close();
  if(await new Promise(resolve=>driver.dispatch(event,resolve)))throw Error("closed event accepted");
});

test("native driver closes during pending startup and rejects late results",async()=>{
  let release,frames=0;
  const evaluate=(code,globals)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(globals),code)(...Object.values(globals));
  const driver=createNativeInterfaceDriver({evaluate,publish:()=>frames++,methods:["storage.getString"],invoke:()=>new Promise(r=>release=r)});
  const prepared={ok:true,interface:{entry:"app.jsx"},code:'async function $main(){await $storage.getString("k");$render("late")}'};
  const ready=new Promise(resolve=>driver.start(JSON.stringify(prepared),'{}',resolve));
  driver.close();
  if(await ready)throw Error("cancelled startup succeeded");
  release('{"ok":true,"value":"late"}');await Promise.resolve();
  if(frames)throw Error("late frame accepted");
});

test("idle native driver retains script state and emits lifecycle callbacks",async()=>{
  const frames=[],calls=[];
  const evaluate=(code,globals)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(globals),code)(...Object.values(globals));
  const driver=createNativeInterfaceDriver({evaluate,publish:json=>frames.push(JSON.parse(json)),methods:["storage.setString"],
    invoke:(method,args)=>{calls.push(JSON.parse(args));return '{"ok":true,"value":true}'}});
  const prepared={ok:true,interface:{entry:"app.jsx"},code:'async function $main(){let n=0;const draw=()=>$render($element.createElement("button",{onClick:()=>{n++;draw()}},[n]));$ui.on("pause",()=>{n+=10});$ui.on("resume",async()=>{await $storage.setString("n",String(n));draw()});draw()}'};
  const call=(method,...args)=>new Promise(resolve=>driver[method](...args,resolve));
  if(!await call("start",JSON.stringify(prepared),"{}"))throw Error("startup failed");
  const first=frames[0],event=JSON.stringify({revision:1,id:first.tree.events.onClick,kind:"onClick"});
  if(!await call("dispatch",event)||!await call("pause"))throw Error("pause failed");
  if(await call("dispatch",event))throw Error("paused dispatch accepted");
  if(!await call("resume"))throw Error("resume failed");
  if(frames.at(-1).tree.children[0]!=="11"||calls[0][1]!=="11")throw Error("state lost across pause");
  if(!await call("dispatch",event)||frames.at(-1).tree.children[0]!=="12")throw Error("resumed event lost");
  driver.close();
});

test("busy native driver refuses suspension and rejects oversized JSON before execution",async()=>{
  let release,frames=[];
  const evaluate=(code,globals)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(globals),code)(...Object.values(globals));
  const driver=createNativeInterfaceDriver({evaluate,publish:j=>frames.push(JSON.parse(j)),methods:["storage.getString"],invoke:()=>new Promise(r=>release=r)});
  const prepared={ok:true,interface:{entry:"app.jsx"},code:'async function $main(){$render($element.createElement("button",{onClick:async()=>{await $storage.getString("x");$render("late")}},[]))}'};
  const call=(method,...args)=>new Promise(resolve=>driver[method](...args,resolve));
  if(!await call("start",JSON.stringify(prepared),"{}"))throw Error("startup");
  const event={revision:1,id:frames[0].tree.events.onClick,kind:"onClick"};
  if(await call("dispatch",JSON.stringify({...event,value:"雪".repeat(30000)})))throw Error("oversize event accepted");
  const action=call("dispatch",JSON.stringify(event));await Promise.resolve();await Promise.resolve();
  if(await call("pause"))throw Error("busy suspension accepted");
  driver.close();
  if(await action)throw Error("closed action accepted");
  release?.('{"ok":true,"value":"late"}');await Promise.resolve();
  if(frames.length!==1)throw Error("late frame");
});

test("native launch snapshots public compiled modules and rejects internal paths",async()=>{
  const calls=[];
  const imports=Object.assign(Object.create({"inherited.js":{ok:true,code:"inherited"}}),{
    "lib/shared.jsx":{ok:true,code:"shared"},
    ".private/secret.js":{ok:true,code:"secret"},
    "__compiled/cache.js":{ok:true,code:"cache"},
    "app.jsx":{ok:true,code:"entry"},
    "lib/data.json":{ok:true,code:"data"},
    "broken.js":{ok:true,code:42},
    "lib/../alias.js":{ok:true,code:"alias"}
  });
  const prepared={ok:true,interface:{entry:"app.jsx"},code:"",imports,fileSnapshot:{"public.txt":"visible",".private/secret.js":"hidden","__BUILD/cache.js":"hidden"}};
  const {session,ready}=beginInterface({prepared,evaluate:(_code,g)=>{
    imports["lib/shared.jsx"].code="mutated";
    if(!g.$import("lib/shared.jsx")||!g.$import("./lib/shared.jsx"))throw Error("valid module rejected");
    for(const path of ["inherited.js",".private/secret.js","__compiled/cache.js","app.jsx","lib/data.json","broken.js","alias.js","../lib/shared.jsx"]){
      if(g.$import(path))throw Error("invalid import accepted: "+path);
    }
    if(g.$file.read("public.txt")!=="visible"||g.$file.exists(".private/secret.js")||g.$file.exists("__BUILD/cache.js"))throw Error("snapshot exposure");
    g.$render("ready");
  },evaluateImport:code=>calls.push(code),publish:()=>{},invoke:async()=>null});
  await ready;
  if(calls.join(",")!=="shared")throw Error("module cache or snapshot invalid");
  await session.close();
});
test("native import detects cycles and does not cache failed evaluations",async()=>{
  let globals,attempts=0;
  const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:"",imports:{"lib.js":{ok:true,code:"lib"}}},
    evaluate:(_code,g)=>{globals=g;let failed=false;try{g.$import("lib.js")}catch(e){failed=e.message.includes("cyclic_import")}
      if(!failed||!g.$import("lib.js")||!g.$import("lib.js"))throw Error("cycle recovery failed");g.$render("ready")},
    evaluateImport:()=>{if(++attempts===1)globals.$import("lib.js")},publish:()=>{},invoke:async()=>null});
  await ready;if(attempts!==2)throw Error("failed import cached or duplicate execution");await session.close();
});

test("closed startup rejects even when an evaluator remains pending after its first frame",async()=>{
  let release,g,imports=0;const frames=[];
  const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:"",imports:{"lib.js":{ok:true,code:"lib"}}},
    evaluate:(_code,globals)=>{g=globals;g.$render("initial");return new Promise(resolve=>release=resolve)},
    evaluateImport:()=>imports++,publish:f=>frames.push(f),invoke:async()=>null});
  const rejected=ready.then(()=>false,e=>e.message.includes("closed"));
  await session.close();
  // The evaluator has not been released; ready must already reject.
  if(!await rejected)throw Error("closed startup became ready");
  let blocked=false;try{g.$import("lib.js")}catch(e){blocked=e.message.includes("closed")}
  if(!blocked||imports!==0)throw Error("closed realm imported code");
  release();await Promise.resolve();
  if(frames.length!==1)throw Error("unexpected frame");
});

test("file directory API exposes only captured public resources and follows lifecycle",async()=>{
  let g;
  const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:"",fileSnapshot:{
    "data.json":'{"n":1}',"lib/a.js":"a","lib/nested/b.txt":"b",".hidden/key.txt":"secret","__compiled/x.js":"internal"
  }},evaluate:(_code,globals)=>{g=globals;g.$render("ready")},publish:()=>{},invoke:async()=>{throw Error("local read used RPC")}});
  await ready;
  if(g.$file.list().join(",")!=="data.json,lib"||g.$file.list("lib").join(",")!=="a.js,nested")throw Error("wrong directory entries");
  if(!g.$file.isDirectory("lib/nested")||g.$file.isDirectory("data.json")||g.$file.list("../").length||g.$file.list(".hidden").length)throw Error("invalid directory");
  if(!g.$ui.isAvailable("file.list")||!g.$ui.isAvailable("file.read")||g.$ui.isAvailable("file.write"))throw Error("wrong capability");
  if(g.$file.readJSON("data.json").n!==1||g.$file.read("lib/nested/b.txt")!=="b")throw Error("existing read failed");
  await session.pause();
  let blocked=false;try{g.$file.readJSON("data.json")}catch(e){blocked=e.message.includes("paused")}
  if(!blocked||g.$ui.isAvailable("file.list"))throw Error("paused access");
  await session.resume();
  if(g.$file.list(".").length!==2)throw Error("resume lost file snapshot");
  await session.close();
  for(const operation of [()=>g.$file.list(),()=>g.$file.isDirectory(),()=>g.$file.read("data.json"),()=>g.$file.exists("data.json"),()=>g.$file.readJSON("data.json")]){
    let denied=false;try{operation()}catch(e){denied=e.message.includes("closed")}if(!denied)throw Error("post-close file access");
  }
});

test("interface HTTP wrappers use only granted native RPC and preserve Widget response shapes",async()=>{
  let g;const calls=[];
  const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:""},evaluate:(_code,globals)=>{g=globals;g.$render("ready")},publish:()=>{},methods:["http.request"],invoke:async(m,job)=>{calls.push([m,job]);return job.metadata?{status:200,body:"ok",headers:{"content-type":"text/plain"}}:"ok"}});
  await ready;
  if(!g.$http.isAvailable()||await g.fetch("https://example.com")!=="ok"||await g.$fetch("https://example.com")!=="ok")throw Error("fetch contract");
  const response=await g.$http.getResponse("https://example.com",{responseType:"base64",timeout:2});
  if(response.status!==200||response.body!=="ok"||calls[2][1].base64!==true)throw Error("metadata contract");
  await g.$http.post("https://example.com",{body:{n:1},headers:{"X-Test":"a"}});
  if(calls[3][0]!=="http.request"||calls[3][1].method!=="POST"||calls[3][1].body!=='{"n":1}'||!calls[3][1].jsonBody)throw Error("post contract");
  let denied=false;try{await g.$http.get("https://example.com",{headers:{bad:1}})}catch{denied=true}
  if(!denied||calls.length!==4)throw Error("invalid headers forwarded");
  await session.pause();if(g.$http.isAvailable())throw Error("paused grant");
  denied=false;try{await g.fetch("https://example.com")}catch{denied=true}
  if(!denied||calls.length!==4)throw Error("paused network access");
  await session.close();
});
test("no network capability means no HTTP host call",async()=>{
  let g,called=0;
  const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:""},evaluate:(_code,globals)=>{g=globals;g.$render("ready")},publish:()=>{},invoke:async()=>{called++}});
  await ready;let denied=false;try{await g.fetch("https://example.com")}catch{denied=true}
  if(g.$http.isAvailable()||!denied||called)throw Error("ungranted HTTP");
  await session.close();
});

test("calendar and reminder facades distinguish read authority from unavailable writes",async()=>{
  let g;const calls=[];
  const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:""},evaluate:(_code,globals)=>{g=globals;g.$render("ready")},publish:()=>{},
    methods:["calendar.authorizationStatus","calendar.events","reminders.authorizationStatus","reminders.items"],
    invoke:async(m,args)=>{calls.push([m,args]);return m.endsWith("authorizationStatus")?"authorized":{items:[]}}});
  await ready;
  if(!g.$calendar.isAvailable()||!g.$reminders.isAvailable()||await g.$calendar.authorizationStatus()!=="authorized")throw Error("capability status");
  await g.$calendar.events({start:"2026-12-01",end:"2026-12-02"});await g.$reminders.items({completed:false});
  if(calls[1][0]!=="calendar.events"||calls[1][1].start!=="2026-12-01"||calls[2][0]!=="reminders.items")throw Error("read mapping");
  for(const operation of [()=>g.$calendar.create({title:"x"}),()=>g.$reminders.setCompleted({id:"x"}),()=>g.$calendar.requestAuthorization()]){
    let denied=false;try{await operation()}catch{denied=true}if(!denied)throw Error("ungranted write or prompt");
  }
  if(calls.length!==3)throw Error("unauthorized operation forwarded");
  await session.pause();if(await g.$reminders.authorizationStatus()!=="unavailable")throw Error("paused availability");
  await session.close();
});

test("system and device snapshots preserve synchronous Widget getters without invented capabilities",async()=>{
  let g;
  const prepared={ok:true,interface:{entry:"app.jsx"},code:"",hostInfo:{system:{platform:"linux",timeZone:{identifier:"Asia/Tokyo"},arbitrary:"hidden"},device:{language:"ja"}}};
  const {session,ready}=beginInterface({prepared,evaluate:(_code,globals)=>{g=globals;g.$render("ready")},publish:()=>{},invoke:async()=>{throw Error("snapshot unexpectedly used RPC")}});
  await ready;
  prepared.hostInfo.system.platform="mutated";
  g.$system.timeZone().identifier="modified";
  if(g.$system.platform()!=="linux"||g.$system.timeZone().identifier!=="Asia/Tokyo"||g.$device.language()!=="ja")throw Error("snapshot not isolated");
  if(!g.$system.isAvailable()||!g.$ui.isAvailable("system.platform")||g.$ui.isAvailable("device.screen")||g.$ui.isAvailable("system.arbitrary"))throw Error("bad capability");
  let denied=false;try{g.$device.screen()}catch(e){denied=e.message.includes("unsupported_platform")}
  if(!denied)throw Error("fake screen data");
  await session.pause();if(g.$device.isAvailable())throw Error("paused snapshot");
  await session.resume();if(g.$device.language()!=="ja")throw Error("snapshot lost on resume");
  await session.close();denied=false;try{g.$system.platform()}catch(e){denied=e.message.includes("closed")}
  if(!denied)throw Error("closed snapshot available");
});

test("native driver rejects detached startup RPC and cancels its late continuation",async()=>{
  let release;const frames=[];
  const evaluate=(code,globals)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(globals),code)(...Object.values(globals));
  const driver=createNativeInterfaceDriver({evaluate,publish:j=>frames.push(JSON.parse(j)),methods:["http.request"],invoke:()=>new Promise(r=>release=r)});
  const prepared={ok:true,interface:{entry:"app.jsx"},code:'async function $main(){fetch("https://example.com").then(()=>{$render("late")},()=>{});$render("initial")}'};
  const result=await new Promise(resolve=>driver.start(JSON.stringify(prepared),"{}",(ok,detail)=>resolve({ok,detail})));
  if(result.ok||!result.detail.includes("detached_rpc"))throw Error("startup detached work accepted");
  release?.('{"ok":true,"value":"late"}');await Promise.resolve();await Promise.resolve();
  if(frames.length!==1)throw Error("late frame delivered");
});
test("native driver rejects detached action RPC instead of granting the next turn",async()=>{
  let release;const frames=[];
  const evaluate=(code,globals)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(globals),code)(...Object.values(globals));
  const driver=createNativeInterfaceDriver({evaluate,publish:j=>frames.push(JSON.parse(j)),methods:["calendar.events"],invoke:()=>new Promise(r=>release=r)});
  const prepared={ok:true,interface:{entry:"app.jsx"},code:'async function $main(){$render($element.createElement("button",{onClick:()=>{$calendar.events().then(()=>{$render("late")},()=>{})}},[]))}'};
  if(!await new Promise(r=>driver.start(JSON.stringify(prepared),"{}",r)))throw Error("startup");
  const event={revision:1,id:frames[0].tree.events.onClick,kind:"onClick"};
  const result=await new Promise(resolve=>driver.dispatch(JSON.stringify(event),(ok,detail)=>resolve({ok,detail})));
  if(result.ok||!result.detail.includes("detached_rpc"))throw Error("detached event accepted");
  release?.('{"ok":true,"value":{}}');await Promise.resolve();
  if(await new Promise(r=>driver.dispatch(JSON.stringify(event),r))||frames.length!==1)throw Error("closed driver accepted event");
});

test("native data facades use explicit read grants and preserve unavailable platforms",async()=>{
  let g;const calls=[];
  const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:""},evaluate:(_code,globals)=>{g=globals;g.$render("ready")},publish:()=>{},
    methods:["photos.authorizationStatus","photos.items","music.authorizationStatus","music.current"],invoke:async(m,args)=>{calls.push([m,args]);return m.endsWith("authorizationStatus")?"authorized":{items:[]}}});
  await ready;
  if(!g.$photos.isAvailable()||!g.$music.isAvailable()||g.$location.isAvailable())throw Error("wrong capabilities");
  await g.$photos.items({limit:2});await g.$music.current();
  if(calls[0][0]!=="photos.items"||calls[0][1].limit!==2||calls[1][0]!=="music.current"||calls[1][1]!==null)throw Error("read mapping");
  for(const request of [()=>g.$location.current(),()=>g.$photos.requestAuthorization(),()=>g.$ui.request("photos.delete",{})]){
    let denied=false;try{await request()}catch{denied=true}if(!denied)throw Error("unexpected native grant");
  }
  if(calls.length!==2)throw Error("ungranted calls reached host");
  await session.pause();if(g.$photos.isAvailable()||await g.$music.authorizationStatus()!=="unavailable")throw Error("paused authority");
  await session.close();
});

test("native health, selected contacts and notification facades require explicit grants and user activation",async()=>{
 let g,frame;const calls=[];
 const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:""},evaluate:(_code,globals)=>{g=globals;g.$render(g.$element.createElement("button",{onClick:async()=>{await g.$notifications.schedule({key:"test"});await g.$notifications.cancel("test")}},[]))},publish:f=>frame=f,methods:["health.authorizationStatus","health.dailyStatistics","contacts.selected","notifications.status","notifications.schedule","notifications.cancel"],invoke:async(m,args)=>{calls.push([m,args]);return true}});
 await ready;
 await g.$health.dailyStatistics({metric:"steps",days:7});await g.$contacts.selected();
 for(const op of [()=>g.$notifications.schedule({key:"test"}),()=>g.$notifications.cancel("test"),()=>g.$health.requestAuthorization(),()=>g.$health.workouts()]){let rejected=false;try{await op()}catch{rejected=true}if(!rejected)throw Error("ungranted call")}
 if(calls.length!==2)throw Error("ungranted call forwarded");
 if(!await session.dispatch({revision:frame.revision,id:frame.tree.events.onClick,kind:"onClick"}))throw Error("click rejected");
 if(calls.length!==4||calls[3][0]!=="notifications.cancel"||calls[3][1]!=="test")throw Error("native mutation mapping");
 await session.close();
});

test("isolated draft manifest cannot mint production capabilities even during native actions",async()=>{
 let frame,g,calls=0,denied=0;
 const prepared={ok:true,interface:{entry:"app.jsx"},code:"",manifest:{permissions:["network","calendar","calendarWrite","remindersWrite","health","contacts","notifications"]},fileSnapshot:{"app.jsx":"draft","notes.txt":"preview only"}};
 const {session,ready}=beginInterface({prepared,methods:[],publish:f=>frame=f,invoke:async()=>{calls++;throw Error("unexpected production RPC")},
  evaluate:(_code,globals)=>{g=globals;g.$render(g.$element.createElement("button",{onClick:async()=>{
   for(const op of [()=>g.$storage.setString("k","v"),()=>g.$calendar.delete({id:"x"}),()=>g.$reminders.delete({id:"x"}),()=>g.$notifications.schedule({key:"x"}),()=>g.$health.dailyStatistics({}),()=>g.$contacts.selected(),()=>g.fetch("https://example.com"),()=>g.$ui.reloadWidget()]){
    try{await op()}catch(e){denied++}
   }
  }},["preview"]))}});
 await ready;
 if(g.$file.read("app.jsx")!=="draft"||g.$file.read("notes.txt")!=="preview only")throw Error("draft snapshot not available");
 if(g.$health.isAvailable()||g.$contacts.isAvailable()||g.$notifications.isAvailable())throw Error("manifest granted capability");
 if(!await session.dispatch({revision:frame.revision,id:frame.tree.events.onClick,kind:"onClick"})||calls!==0||denied!==8)throw Error("preview leaked production authority");
 await session.close();
});

test("trusted mock preview is isolated, bounded, and ignores manifest and real grants",async()=>{
 const open=async methods=>{let g;const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:"",manifest:{permissions:["network"],preview:true},hostInfo:{device:{name:"PRIVATE"}}},methods,publish:()=>{},invoke:()=>{throw Error("REAL RPC")},evaluate:(_,globals)=>{g=globals;g.$render("preview")}});await ready;return {session,g}};
 const first=await open(["preview.local","http.request","calendar.delete"]), second=await open(["preview.local"]);
 const {g,session}=first;
 if(g.$device.isAvailable()||g.$http.isAvailable()||!g.$contacts.isAvailable())throw Error("preview capabilities");
 if(await g.$storage.getString("k")!=="")throw Error("initial storage");
 await g.$storage.setString("k","v");if(await second.g.$storage.getString("k")!=="")throw Error("cross-preview storage");
 if(!await g.$storage.compareAndSetString("k","v","next")||await g.$storage.compareAndSetString("k","v","bad"))throw Error("CAS");
 await g.$storage.setJSON("json",{b:2,a:1});if(!await g.$storage.compareAndSetJSON("json",{a:1,b:2},{a:3}))throw Error("JSON CAS");
 if((await g.$contacts.selected())[0].id!=="preview-contact"||(await g.$calendar.events()).source!=="preview")throw Error("fixtures");
 if((await g.$health.stepCountToday()).value!==4200||(await g.$health.dailyStatistics({metric:"steps",days:3})).items.length!==3)throw Error("synthetic health readings");
 let badHistory=false;try{await g.$health.dailyStatistics({metric:"steps",days:32})}catch{badHistory=true}if(!badHistory)throw Error("unbounded history");
 for(const op of [()=>g.$storage.setString("large","x".repeat(65537)),()=>g.$storage.setJSON("bad",[]),()=>g.fetch("https://example.com"),()=>g.$calendar.delete({}),()=>g.$notifications.schedule({})]){
  let denied=false;try{await op()}catch{denied=true}if(!denied)throw Error("preview accepted disallowed request");
 }
 await session.pause();let denied=false;try{await g.$storage.getString("k")}catch{denied=true}if(!denied)throw Error("paused storage");
 await session.resume();if(await g.$storage.getString("k")!=="next")throw Error("resume lost storage");
 await session.close();await second.session.close();
 const third=await open(["preview.local"]);if(await third.g.$storage.getString("k")!=="")throw Error("restart retained storage");await third.session.close();
});


test("native driver refuses detached lifecycle work without requiring an RPC",async()=>{
  const frames=[];let release;
  const evaluate=(code,globals)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(globals),"wait",code)(...Object.values(globals),()=>new Promise(r=>release=r));
  const driver=createNativeInterfaceDriver({evaluate,publish:j=>frames.push(JSON.parse(j)),invoke:async()=>'{"ok":true}'});
  const prepared={ok:true,interface:{entry:"app.jsx"},code:'async function $main(){$ui.on("navigate",async()=>{await wait();try{$render("late")}catch{}});$render($element.createElement("button",{onClick:()=>{void $ui.navigate("/next")}},[]))}'};
  if(!await new Promise(r=>driver.start(JSON.stringify(prepared),"{}",r)))throw Error("startup failed");
  const event={revision:1,id:frames[0].tree.events.onClick,kind:"onClick"};
  const result=await new Promise(resolve=>driver.dispatch(JSON.stringify(event),(ok,detail)=>resolve({ok,detail})));
  if(result.ok||!result.detail.includes("detached_rpc"))throw Error("detached lifecycle work accepted");
  release();await Promise.resolve();await Promise.resolve();
  if(frames.length!==1||await new Promise(r=>driver.dispatch(JSON.stringify(event),r)))throw Error("closed realm delivered late event");
});


test("preview CAS refuses a different existing storage type while allowing missing keys",async()=>{
 let g;const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:""},methods:["preview.local"],publish:()=>{},invoke:()=>{throw Error("real RPC")},evaluate:(_,globals)=>{g=globals;g.$render("preview")}});
 await ready;
 if(!await g.$storage.compareAndSetJSON("missing",{},{a:1}))throw Error("missing object CAS failed");
 if(await g.$storage.compareAndSetString("missing","","overwritten"))throw Error("object replaced by string CAS");
 if((await g.$storage.getJSON("missing")).a!==1)throw Error("object changed");
 await g.$storage.setString("string","");
 if(await g.$storage.compareAndSetJSON("string",{},{a:2}))throw Error("string replaced by object CAS");
 if(!await g.$storage.compareAndSetString("string","","ok"))throw Error("matching string CAS failed");
 await g.$storage.remove("missing");
 if(!await g.$storage.compareAndSetString("missing","","new"))throw Error("removed key not treated as missing");
 await session.close();
});

test("weather facade exposes only the host's explicit forecast grant and denies isolated preview",async()=>{
 let globals, calls=[];
 const prepared={ok:true,interface:{entry:"app.jsx"},code:"",manifest:{permissions:["weather","network"],networkDomains:["api.met.no"],minimumRuntimeVersion:"1.6"}};
 const options={latitude:42.85,longitude:140.65,hours:24};
 const launch=methods=>beginInterface({prepared,methods,publish:()=>{},evaluate:(_,g)=>{globals=g;g.$render("ready")},invoke:async(method,args)=>{calls.push([method,args]);return {provider:"test"}}});
 const allowed=launch(["weather.forecast"]);await allowed.ready;
 if(!globals.$weather.isAvailable()||(await globals.$weather.forecast(options)).provider!=="test"||calls.length!==1||calls[0][0]!=="weather.forecast"||calls[0][1].latitude!==42.85)throw Error("weather grant not routed");
 await allowed.session.close();
 for(const methods of [[],["preview.local","weather.forecast"]]){
  const denied=launch(methods);await denied.ready;
  if(globals.$weather.isAvailable())throw Error("weather granted by manifest or preview");
  let rejected=false;try{await globals.$weather.forecast(options)}catch{rejected=true}
  if(!rejected||calls.length!==1)throw Error("weather bridge escaped");
  await denied.session.close();
 }
});
