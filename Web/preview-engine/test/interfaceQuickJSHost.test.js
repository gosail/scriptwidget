import test from "node:test";
import { installQuickJSInterface } from "../src/interface/quickjsHost.js";

test("QuickJS protocol hides raw bridge, authenticates commands and retains state",async()=>{
  const token="0123456789abcdef".repeat(2),frames=[],completions=[],invocations=[];
  const global={__swEvaluate:()=>{},__swNative:(op,text)=>{
    if(op==="interface.frame")frames.push(JSON.parse(text));
    else if(op==="interface.complete")completions.push(JSON.parse(text));
    else if(op==="interface.invoke"){invocations.push(JSON.parse(text));return '{"ok":true,"value":"saved"}'}
    else throw Error("unexpected operation "+op);
    return null;
  }};
  installQuickJSInterface(global);
  if("__swNative" in global||"__swEvaluate" in global)throw Error("raw bridge leaked");
  global.__swInterfaceBoot(token,'["storage.getString"]');
  if("__swInterfaceBoot" in global)throw Error("boot remained accessible");
  const call=(kind,...args)=>global.__swInterfaceCommand(token,kind,...args);
  const settle=async kind=>{for(let i=0;i<60;i++){const done=completions.find(x=>x.kind===kind);if(done)return done.ok;await Promise.resolve()}throw Error("missing completion "+kind)};
  const prepared={ok:true,interface:{entry:"app.jsx"},code:'async function $main(){let n=0;const name=await $storage.getString("k");const draw=()=>$render($element.createElement("button",{onClick:()=>{n++;draw()}},[name,n]));draw()}'};
  if(global.__swInterfaceCommand("wrong","start",JSON.stringify(prepared),"{}")!=="0"||frames.length)throw Error("unauthorized boot");
  call("start",JSON.stringify(prepared),"{}");
  if(!await settle("start")||frames[0].tree.children.join(",")!=="saved,0")throw Error("start failed");
  const event=JSON.stringify({revision:1,id:frames[0].tree.events.onClick,kind:"onClick"});
  call("dispatch",event);if(!await settle("dispatch")||frames[1].tree.children.join(",")!=="saved,1")throw Error("event failed");
  if(invocations.length!==1||invocations[0].method!=="storage.getString")throw Error("wrong RPC");
  call("pause");if(!await settle("pause"))throw Error("pause failed");
  call("resume");if(!await settle("resume"))throw Error("resume failed");
  call("close");if(call("dispatch",event)!=="0")throw Error("closed command accepted");
});

test("QuickJS protocol accepts deferred host replies only once and ignores stale IDs",async()=>{
  const token="abcdef0123456789".repeat(2),frames=[],completions=[],rpc=[];
  const global={__swEvaluate:()=>{},__swNative:(op,text)=>{
    if(op==="interface.frame")frames.push(JSON.parse(text));
    else if(op==="interface.complete")completions.push(JSON.parse(text));
    else if(op==="interface.invoke")rpc.push(JSON.parse(text));
    return null;
  }};
  installQuickJSInterface(global);global.__swInterfaceBoot(token,'["storage.getString"]');
  const call=(kind,...args)=>global.__swInterfaceCommand(token,kind,...args);
  const prepared={ok:true,interface:{entry:"app.jsx"},code:'async function $main(){$render(await $storage.getString("key"))}'};
  call("start",JSON.stringify(prepared),"{}");
  if(rpc.length!==1)throw Error("request missing");
  if(call("resolve","99",'{"ok":true,"value":"fake"}')!=="0")throw Error("unknown ID");
  if(call("resolve",String(rpc[0].id),'{"ok":true,"value":"real"}')!=="1")throw Error("reply denied");
  if(call("resolve",String(rpc[0].id),'{"ok":true,"value":"duplicate"}')!=="0")throw Error("replay accepted");
  for(let i=0;i<60&&!completions.length;i++)await Promise.resolve();
  if(frames.length!==1||frames[0].tree!=="real"||!completions[0]?.ok)throw Error("reply not delivered");
  call("close");
});
