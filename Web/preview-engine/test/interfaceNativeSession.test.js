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
