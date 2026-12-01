import test from "node:test";
import { createInterfaceSession, copyJSON } from "../src/interface/session.js";

test("persistent state and stale event isolation", async()=>{const frames=[];let n=0;const s=createInterfaceSession({publish:x=>frames.push(x),invoke:async()=>null});const {$element,$render} = s.globals;const draw=()=>$render($element.createElement("button",{onClick:()=>{n++;draw()}},[String(n)]));draw();let f=frames[0];const e={revision:f.revision,id:f.tree.events.onClick,kind:"onClick"};if(await s.dispatch(e)!==true||frames[1].tree.children[0]!=="1")throw Error("state lost");if(await s.dispatch(e)!==true||frames[2].tree.children[0]!=="2")throw Error("queued event lost");$render($element.createElement("text",{},["removed"]));if(await s.dispatch(e)!==false)throw Error("removed event");s.close();if(await s.dispatch(e)!==false)throw Error("closed event")});

test("lifecycle and explicit method allowance", async()=>{const events=[];const s=createInterfaceSession({route:{path:"/calendar",params:{date:"2026-12-10"}},publish:()=>{},methods:["storage.get"],invoke:async(m,x)=>({m,x})});const {$ui}=s.globals;$ui.on("pause",()=>events.push("pause"));$ui.on("resume",()=>events.push("resume"));$ui.on("close",()=>events.push("close"));if($ui.getParams().date!=="2026-12-10")throw Error("route");if((await $ui.request("storage.get",{key:"a"})).m!=="storage.get")throw Error("bridge");for(const name of ["file.delete","constructor"]){let denied=false;try{await $ui.request(name)}catch{denied=true}if(!denied)throw Error("unexpected grant")}s.pause();s.resume();s.close();s.close();if(events.join(",")!=="pause,resume,close")throw Error("lifecycle")});

test("reject forged nodes and unsafe payloads", async()=>{const s=createInterfaceSession({publish:()=>{},invoke:async()=>null,methods:["read"]});for(const fn of [()=>s.globals.$render({tag:"button"}),()=>s.globals.$render(s.globals.$element.createElement("button",{onClick:"evil"},[])),()=>copyJSON(JSON.parse('{"__proto__":1}')),()=>copyJSON({x:()=>{}})]){let denied=false;try{fn()}catch{denied=true}if(!denied)throw Error("accepted unsafe input")}s.close()});

test("close rejects pending bridge results", async()=>{let finish;const s=createInterfaceSession({publish:()=>{},methods:["read"],invoke:()=>new Promise(r=>finish=r)});const pending=s.globals.$ui.request("read");s.close();finish({secret:"not delivered"});let denied=false;try{await pending}catch{denied=true}if(!denied)throw Error("stale result delivered")});

test("pause invalidates outstanding bridge result even after resume",async()=>{let finish;const s=createInterfaceSession({publish:()=>{},methods:["read"],invoke:()=>new Promise(r=>finish=r)});const pending=s.globals.$ui.request("read");s.pause();s.resume();finish("stale");let denied=false;try{await pending}catch{denied=true}if(!denied)throw Error("paused result leaked");s.close()});

test("normal close awaits bounded-host cleanup callbacks",async()=>{let release;const s=createInterfaceSession({publish:()=>{},invoke:async()=>null});let finished=false;s.globals.$ui.on("close",async()=>{await new Promise(r=>release=r);finished=true});const p=s.close();if(finished)throw Error("premature close");release();await p;if(!finished)throw Error("cleanup not awaited")});

test("native JSX session rejects embedded web content and web-message handlers",async()=>{const s=createInterfaceSession({publish:()=>{},invoke:async()=>null});const {$element,$render}=s.globals;for(const tag of ["webview","iframe","html","script","object","embed"]){let rejected=false;try{$render($element.createElement(tag,{},[]))}catch{rejected=true}if(!rejected)throw Error("embedded web content accepted: "+tag)}let rejected=false;try{$render($element.createElement("button",{onMessage:()=>{}},[]))}catch{rejected=true}if(!rejected)throw Error("web message handler accepted");await s.close()});

test("local navigation changes route and back restores it",async()=>{const s=createInterfaceSession({publish:()=>{},invoke:async()=>null});const {$ui}=s.globals;const paths=[];$ui.on("navigate",route=>paths.push(route.path));if(!$ui.isAvailable("ui.navigate")||$ui.isAvailable("ui.reloadWidget"))throw Error("capability mismatch");await $ui.navigate("/date",{date:"2026-12-10"});if($ui.getParams().date!=="2026-12-10")throw Error("params");await $ui.back();if($ui.getPath()!=="/"||paths.join(",")!=="/date,/")throw Error("history");await s.close()});

test("event identities follow flattened DOM siblings, not Fragment array boundaries",async()=>{
  const frames=[],calls=[];const s=createInterfaceSession({publish:f=>frames.push(f),invoke:async()=>null});
  const {$element,$render}=s.globals;
  const button=label=>$element.createElement("button",{key:"stable",onClick:()=>calls.push(label)},[label]);
  $render([null,[button("first")]]);
  const f=frames.at(-1),id=f.tree[1][0].events.onClick;
  $render(button("second"));
  if(frames.at(-1).tree.events.onClick!==id)throw Error("fragment remounted a continuous key");
  if(!await s.dispatch({revision:f.revision,id,kind:"onClick"}))throw Error("queued event lost");
  if(calls.join(",")!=="second")throw Error("stale handler");
  let rejected=false;try{$render([[button("a")],[button("b")]])}catch{rejected=true}
  if(!rejected)throw Error("duplicate flattened key accepted");
  $render(null);$render([button("remount")]);
  if(frames.at(-1).tree[0].events.onClick===id)throw Error("remount reused stale identity");
  await s.close();
});

test("unkeyed event identity ignores empty siblings, but changes on a real position shift",async()=>{
  const frames=[];const s=createInterfaceSession({publish:f=>frames.push(f),invoke:async()=>null});
  const {$element,$render}=s.globals;const button=()=>$element.createElement("button",{onClick:()=>{}},[]);
  $render([null,[false,button()]]);const id=frames.at(-1).tree[1][1].events.onClick;
  $render([button()]);if(frames.at(-1).tree[0].events.onClick!==id)throw Error("empty node changed identity");
  $render(["text",button()]);if(frames.at(-1).tree[1].events.onClick===id)throw Error("position shift reused identity");
  await s.close();
});

test("cancellation releases request slots even when the host never settles",async()=>{
  const pending=[],s=createInterfaceSession({publish:()=>{},methods:["read"],invoke:()=>new Promise(resolve=>pending.push(resolve))});
  const {$ui}=s.globals;
  const requests=Array.from({length:16},()=>$ui.request("read").then(()=>false,e=>e.message.includes("cancelled")));
  if(pending.length!==16)throw Error("requests not dispatched");
  s.pause();
  if($ui.capabilities().length||$ui.isAvailable("read"))throw Error("paused capabilities inconsistent");
  s.resume();
  const fresh=$ui.request("read");
  if(pending.length!==17)throw Error("cancelled request retained a slot");
  if(!(await Promise.all(requests)).every(Boolean))throw Error("requests not immediately cancelled");
  pending[0]("old");pending[16]("fresh");
  if(await fresh!=="fresh")throw Error("new request failed");
  const last=$ui.request("read").then(()=>false,e=>e.message.includes("cancelled"));
  await s.close();
  if(!await last)throw Error("close did not cancel unresolved request");
});

test("payload copy rejects sparse and accessor arrays and enforces UTF-8 byte limits",()=>{
  let accessed=false;
  const getter=[];Object.defineProperty(getter,"0",{enumerable:true,get(){accessed=true;return "secret"}});
  const custom=[1];custom.extra=2;
  const sparse=new Array(1);
  for(const value of [getter,custom,sparse,"雪".repeat(180000),["雪".repeat(100000),"雪".repeat(100000)]]){
    let rejected=false;try{copyJSON(value)}catch{rejected=true}
    if(!rejected)throw Error("invalid payload accepted");
  }
  if(accessed)throw Error("array accessor executed");
  if(copyJSON(["雪",false,3]).join(",")!=="雪,false,3")throw Error("valid JSON changed");
});

test("whole-frame UTF-8 budget includes multibyte text and aggregate properties",()=>{
  const frames=[],s=createInterfaceSession({publish:f=>frames.push(f),invoke:async()=>null});
  const {$element,$render}=s.globals;
  $render("valid");
  for(const tree of ["雪".repeat(180000),["😀".repeat(70000),"😀".repeat(70000)],
    $element.createElement("text",{a:"雪".repeat(100000),b:"雪".repeat(100000)},[]),
    $element.createElement("text",Object.fromEntries(Array.from({length:129},(_,i)=>["p"+i,0])),[])]){
    let denied=false;try{$render(tree)}catch(e){denied=e.message.includes("tree_limit")}
    if(!denied)throw Error("oversized native frame accepted");
  }
  if(frames.length!==1)throw Error("invalid frame published");
  $render("next");if(frames[1].revision!==2)throw Error("failed frame advanced revision");
  s.close();
});

test("disabled ancestors revoke queued and previously mounted event tokens",async()=>{
  const frames=[],calls=[];const s=createInterfaceSession({publish:f=>frames.push(f),invoke:async()=>null});
  const {$element,$render}=s.globals;
  const draw=(disabled=false,childDisabled=false)=>$render($element.createElement("vstack",{disabled},[
    [$element.createElement("button",{key:"x",disabled:childDisabled,onClick:()=>calls.push("click")},[])]]));
  draw();const event={revision:1,id:frames[0].tree.children[0][0].events.onClick,kind:"onClick"};
  const queued=s.dispatch(event);draw(true);
  if(await queued||await s.dispatch(event)||calls.length)throw Error("disabled action executed");
  if(frames[1].tree.children[0][0].events.onClick!==undefined)throw Error("disabled token published");
  draw();const id=frames[2].tree.children[0][0].events.onClick;
  if(id===event.id||await s.dispatch(event))throw Error("revoked token reused");
  if(!await s.dispatch({...event,revision:3,id})||calls.length!==1)throw Error("new token did not work");
  draw(false,true);if(await s.dispatch({...event,revision:3,id}))throw Error("disabled control accepted");
  await s.close();
});
test("shared event value budget rejects oversized UTF-8 payloads",async()=>{
  let frame,calls=0;const s=createInterfaceSession({publish:f=>frame=f,invoke:async()=>null});
  s.globals.$render(s.globals.$element.createElement("textfield",{onInput:()=>calls++},[]));
  const event={revision:frame.revision,id:frame.tree.events.onInput,kind:"onInput"};
  if(await s.dispatch({...event,value:"雪".repeat(23000)})||calls)throw Error("oversized event accepted");
  if(!await s.dispatch({...event,value:"日本語"})||calls!==1)throw Error("valid event denied");
  await s.close();
});

test("queued dispatch snapshots token, revision, acknowledgement and payload",async()=>{
  const frames=[],calls=[];let release;
  const s=createInterfaceSession({publish:f=>frames.push(f),invoke:async()=>null});
  const {$element,$render}=s.globals;
  const draw=()=>$render([
    $element.createElement("button",{key:"wait",onClick:()=>new Promise(r=>release=r)},[]),
    $element.createElement("textfield",{key:"a",onInput:v=>{calls.push(["a",v]);draw()}},[]),
    $element.createElement("textfield",{key:"b",onInput:v=>{calls.push(["b",v]);draw()}},[])
  ]);
  draw();const tree=frames[0].tree;
  const blocked=s.dispatch({revision:1,id:tree[0].events.onClick,kind:"onClick"});
  await Promise.resolve();
  const event={revision:1,id:tree[1].events.onInput,kind:"onInput",inputSequence:4,value:{text:"original"}};
  const queued=s.dispatch(event);
  event.id=tree[2].events.onInput;event.revision=999;event.inputSequence=999;event.value.text="mutated";
  release();if(!await blocked||!await queued)throw Error("admitted event lost");
  if(calls.length!==1||calls[0][0]!=="a"||calls[0][1].text!=="original")throw Error("queued event was retargeted");
  const ack=frames.at(-1).inputAck;
  if(ack.id!==tree[1].events.onInput||ack.sequence!==4)throw Error("acknowledgement changed");
  await s.close();
});

test("sensitive native operations require an active click or submit, not startup, input or resume",async()=>{
  let frame, calls=[];const methods=["calendar.create","calendar.update","reminders.setCompleted","calendar.requestAuthorization"];
  const s=createInterfaceSession({methods,publish:f=>frame=f,invoke:async(m)=>{calls.push(m);return true}});
  const {$element,$render,$ui}=s.globals;
  const denied=async(m)=>{try{await $ui.request(m);return false}catch(e){return e.message.includes("user_action_required")}};
  for(const m of methods)if(!await denied(m))throw Error("startup mutation allowed");
  $render([$element.createElement("button",{onClick:async()=>{await $ui.request("calendar.create");await $ui.request("reminders.setCompleted")}},[]),
    $element.createElement("textfield",{onInput:async()=>{if(!await denied("calendar.update"))throw Error("input mutation allowed")},onSubmit:()=> $ui.request("calendar.requestAuthorization")},[])]);
  const click={revision:frame.revision,id:frame.tree[0].events.onClick,kind:"onClick"};
  const input={revision:frame.revision,id:frame.tree[1].events.onInput,kind:"onInput"};
  const submit={revision:frame.revision,id:frame.tree[1].events.onSubmit,kind:"onSubmit"};
  if(!await s.dispatch(input)||calls.length)throw Error("input authority");
  if(await s.dispatch({...click,revision:999}))throw Error("forged action");
  if(!await s.dispatch(click)||!await s.dispatch(submit)||calls.join(",")!=="calendar.create,reminders.setCompleted,calendar.requestAuthorization")throw Error("valid activation failed");
  if(!await denied("calendar.create"))throw Error("lease survived turn");
  $ui.on("resume",async()=>{if(!await denied("calendar.update"))throw Error("resume mutation allowed")});
  await s.pause();await s.resume();if(calls.length!==3)throw Error("resume forwarded mutation");
  await s.close();
});

test("calendar and reminder deletion require live native user action",async()=>{let frame;const calls=[];const s=createInterfaceSession({methods:["calendar.delete","reminders.delete"],publish:f=>frame=f,invoke:async(m,args)=>{calls.push([m,args]);return true}});const {$ui,$render,$element}=s.globals;for(const m of ["calendar.delete","reminders.delete"]){let denied=false;try{await $ui.request(m,{id:"x"})}catch(e){denied=e.message.includes("user_action_required")}if(!denied)throw Error("startup delete allowed")} $render($element.createElement("button",{onClick:async()=>{await $ui.request("calendar.delete",{id:"x"});await $ui.request("reminders.delete",{id:"y"})}},[]));if(!await s.dispatch({revision:frame.revision,id:frame.tree.events.onClick,kind:"onClick"})||calls.length!==2)throw Error("native delete failed");await s.close();});

test("portable table and bar chart lower to bounded native layout data",()=>{
 const frames=[];const s=createInterfaceSession({publish:f=>frames.push(f),invoke:async()=>null});
 const {$element,$render}=s.globals;const e=$element.createElement;
 $render([e("table",{columns:["Name","Value"],rows:[["A",2],["B",3]]},[]),e("chart",{data:[{label:"A",value:2},{label:"B",value:4}],max:4},[])]);
 const [table,chart]=frames[0].tree;
 if(table.tag!=="grid"||table.props.columns!==2||table.children.length!==6||table.children[2].children[0]!=="A")throw Error("table mapping");
 if(chart.tag!=="vstack"||chart.children[0].children[1].tag!=="progress"||chart.children[0].children[1].props.value!==.5)throw Error("chart mapping");
 for(const job of [()=>e("table",{columns:[],rows:[]},[]),()=>e("table",{columns:["a"],rows:Array(129).fill([])},[]),()=>e("chart",{data:[{label:"bad",value:-1}]},[])]){
  let denied=false;try{job()}catch{denied=true}if(!denied)throw Error("bad component accepted");
 }
});
test("controlled tabs and sidebar revoke hidden page events without promoting selection to write authority",async()=>{
 let frame,selected="a",calls=0,denied=false;
 const s=createInterfaceSession({methods:["calendar.delete"],publish:f=>frame=f,invoke:async()=>{calls++;return true}});
 const {$element,$render,$ui}=s.globals;const e=$element.createElement;
 const draw=()=> $render(e("tabs",{value:selected,onChange:async v=>{try{await $ui.request("calendar.delete",{})}catch(e){denied=e.message.includes("user_action_required")}selected=v;draw()}},[
  e("tab",{value:"a",title:"A"},[e("button",{onClick:()=>{calls++}},["A"])]),e("tab",{value:"b",title:"B"},[e("button",{onClick:()=>{calls+=10}},["B"])])
 ]));
 draw();const stale={revision:frame.revision,id:frame.tree.children[1].children[0].events.onClick,kind:"onClick"};
 const change={revision:frame.revision,id:frame.tree.children[0].events.onChange,kind:"onChange",value:"b"};
 if(!await s.dispatch(change)||!denied||calls||await s.dispatch(stale))throw Error("hidden page retained authority");
 if(frame.tree.children[1].props.key!=="page-b")throw Error("incorrect page");
 await s.close();
});

test("native images reject unsafe paths and enforce aggregate frame resource limits",()=>{
 const frames=[];const s=createInterfaceSession({publish:f=>frames.push(f),invoke:async()=>null});
 const {$element,$render}=s.globals;const image=src=>$element.createElement("image",{src},[]);
 $render(Array.from({length:8},()=>image("assets/photo.jpg")));
 for(const source of ["https://example.com/a.png","../private.png","assets/../a.png","assets/.secret.png","__compiled/a.png","/a.png","a.gif"]){
  let failed=false;try{$render(image(source))}catch(e){failed=e.message.includes("invalid_image")}
  if(!failed)throw Error("unsafe image accepted: "+source);
 }
 let failed=false;try{$render(Array.from({length:9},()=>image("a.png")))}catch(e){failed=e.message.includes("image_limit")}
 if(!failed||frames.length!==1)throw Error("aggregate image budget");
});

test("tabs reject oversized empty fragment trees before normalization",()=>{
 const s=createInterfaceSession({publish:()=>{},invoke:async()=>null});const e=s.globals.$element.createElement;
 let rejected=false;
 try{e("tabs",{},Array(5000).fill(null))}catch(error){rejected=error.message.includes("component_limit")}
 if(!rejected)throw Error("oversized fragment accepted");
});

test("closed native modal removes child events and rejects multiple simultaneous modals",async()=>{
 let frame,open=true,count=0;const s=createInterfaceSession({publish:f=>frame=f,invoke:async()=>null});
 const e=s.globals.$element.createElement, render=s.globals.$render;
 const draw=()=>render([e("dialog",{open,onChange:()=>{open=false;draw()}},[e("button",{onClick:()=>count++},["Confirm"])])]);
 draw();const modal=frame.tree[0],click={revision:frame.revision,id:modal.children[0].events.onClick,kind:"onClick"};
 if(!await s.dispatch({revision:frame.revision,id:modal.events.onChange,kind:"onChange",value:false})||frame.tree[0]!==null||await s.dispatch(click)||count)throw Error("closed modal retained event");
 let denied=false;try{render([e("dialog",{open:true},[]),e("sheet",{open:true},[])])}catch(e){denied=e.message.includes("modal_limit")}
 if(!denied)throw Error("multiple modals accepted");await s.close();
});

test("explicit native chart types validate signed values, unique labels and pie totals",()=>{
 let frame;const s=createInterfaceSession({publish:f=>frame=f,invoke:async()=>null});const e=s.globals.$element.createElement;
 s.globals.$render(e("chart",{type:"line",data:[{label:"A",value:-1},{label:"B",value:2}]},[]));
 if(frame.tree.tag!=="chartplot"||frame.tree.props.data[0].value!==-1||frame.tree.children.length!==2)throw Error("native plot contract");
 for(const props of [{type:"pie",data:[{label:"A",value:-1}]},{type:"pie",data:[{label:"A",value:0}]},{type:"line",data:[{label:"A",value:1},{label:"A",value:2}]},{type:"bar",data:[{label:"A",value:Infinity}]},{type:"unknown",data:[{label:"A",value:1}]}]){
  let denied=false;try{s.globals.$render(e("chart",props,[]))}catch(e){denied=true}if(!denied)throw Error("invalid plot accepted");
 }
 let denied=false;try{s.globals.$render(e("chartplot",{type:"pie",data:[{label:"A",value:-1}]},[]))}catch(e){denied=true}if(!denied)throw Error("internal chart bypass");
 denied=false;try{e("chartplot",{type:"line",data:[{label:"A",value:1}]},[e("button",{onClick:()=>{}},[])])}catch{denied=true}if(!denied)throw Error("raw internal plot accepted");
});


test("select and tab authority follows enabled options across queued frames",async()=>{
  let frame,calls=[];const s=createInterfaceSession({publish:f=>frame=f,invoke:async()=>null});
  const {$element,$render}=s.globals,e=$element.createElement;
  const draw=(disabled=false,include=true)=>$render(e("tabs",{value:"a",onChange:v=>calls.push(v)},[
    e("tab",{value:"a"},[]),include?e("tab",{value:"b",disabled},[]):null]));
  const event=value=>({revision:frame.revision,id:frame.tree.children[0].events.onChange,kind:"onChange",value});
  draw();const first=event("b");const queued=s.dispatch(first);draw(true);
  if(frame.tree.children[0].children[1].props.disabled!==true)throw Error("disabled tab lost");
  if(await queued||await s.dispatch(event("b"))||await s.dispatch(event("missing")))throw Error("invalid selection delivered");
  draw();if(await s.dispatch(first))throw Error("revoked token revived");
  if(!await s.dispatch(event("b"))||calls.join(",")!=="b")throw Error("valid selection denied");
  const removed=s.dispatch(event("b"));draw(false,false);draw();if(await removed)throw Error("removed option replayed");
  $render(e("select",{onInput:v=>calls.push(v)},[[e("option",{value:3},["Three"]),e("option",{value:"x",disabled:true},[])]]));
  const input=value=>({revision:frame.revision,id:frame.tree.events.onInput,kind:"onInput",value});
  if(await s.dispatch(input("x"))||!await s.dispatch(input("3"))||calls.join(",")!=="b,3")throw Error("direct select validation");
  await s.close();
});


test("navigation listeners cannot borrow click authority and stale navigation cannot report success",async()=>{
  let frame,release;const writes=[];
  const s=createInterfaceSession({methods:["calendar.create"],publish:f=>frame=f,invoke:async m=>{writes.push(m);return true}});
  const {$ui,$element,$render}=s.globals;let denied=false;
  const off=$ui.on("navigate",async()=>{try{await $ui.request("calendar.create",{})}catch(e){denied=e.message.includes("user_action_required")}});
  $render($element.createElement("button",{onClick:async()=>{await $ui.navigate("/one");await $ui.request("calendar.create",{})}},[]));
  if(!await s.dispatch({revision:1,id:frame.tree.events.onClick,kind:"onClick"})||!denied||writes.length!==1||!s.isQuiescent())throw Error("navigation borrowed click authority");
  off();$ui.on("navigate",()=>new Promise(r=>release=r));
  const pending=$ui.back();if(s.isQuiescent())throw Error("pending listener not counted");
  await s.pause();await s.resume();release();
  if(await pending||!s.isQuiescent())throw Error("stale navigation reported success");
  await s.close();
});


test("modal revokes background event authority including queued events",async()=>{
 let frame,open=false,calls=0;
 const s=createInterfaceSession({publish:f=>frame=f,invoke:async()=>null});
 const {$element,$render}=s.globals,e=$element.createElement;
 const draw=()=> $render([e("button",{key:"background",onClick:()=>calls++},["Background"]),e("sheet",{open,onChange:()=>{open=false;draw()}},[e("button",{onClick:()=>calls+=10},["Modal"])])]);
 draw();const old={revision:frame.revision,id:frame.tree[0].events.onClick,kind:"onClick"};
 const queued=s.dispatch(old);open=true;draw();
 if(frame.tree[0].events.onClick||await queued||await s.dispatch(old))throw Error("background authority retained");
 const modal=frame.tree[1];
 if(!await s.dispatch({revision:frame.revision,id:modal.children[0].events.onClick,kind:"onClick"})||calls!==10)throw Error("modal callback denied");
 if(!await s.dispatch({revision:frame.revision,id:modal.events.onChange,kind:"onChange",value:false}))throw Error("dismiss denied");
 if(await s.dispatch(old)||!await s.dispatch({revision:frame.revision,id:frame.tree[0].events.onClick,kind:"onClick"})||calls!==11)throw Error("background token replay");
 await s.close();
});

test("gauge and ring retain Widget fraction semantics and bound native drawing",()=>{
 let frame;const session=createInterfaceSession({publish:f=>frame=f,invoke:async()=>null});
 const e=session.globals.$element.createElement;
 session.globals.$render([e("gauge",{value:"0.6",style:"linear",current:"60",min:"0",max:"100"},[]),e("ring",{value:1,frame:"72",thickness:"10",color:"#22c55e",trackColor:"#e2e8f0"},[])]);
 const [gauge,ring]=frame.tree;
 if(gauge.children[0].props.value!==.6||gauge.children[0].props.presentation!=="linear"||gauge.children[1].children[0]!=="60")throw Error("gauge fraction or labels");
 const meter=ring.children[0].props;
 if(meter.presentation!=="ring"||meter.value!==1||meter.diameter!==72||meter.thickness!==10||meter.color!=="#22c55e")throw Error("ring props");
 for(const props of [{value:2},{value:NaN},{value:""},{frame:"999"},{thickness:0},{color:"url(evil)"},{trackColor:"#zzzzzz"}]){
   let rejected=false;try{e("ring",props,[])}catch{rejected=true}if(!rejected)throw Error("invalid meter accepted");
 }
 session.close();
});
