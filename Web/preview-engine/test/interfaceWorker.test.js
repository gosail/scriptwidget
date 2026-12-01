import test from "node:test";
import assert from "node:assert/strict";
import { interfaceWorkerBootstrap } from "../src/interface/workerBootstrap.js";
import { launchInterface } from "../src/interface/launch.js";

test("preview worker retains callbacks, answers heartbeat and closes",async()=>{
  const sent=[];let receive;
  const scope={postMessage:value=>sent.push(JSON.parse(value)),addEventListener:(_type,fn)=>{receive=fn}};
  interfaceWorkerBootstrap(launchInterface,scope);
  await receive({data:{type:"start",prepared:{ok:true,interface:{entry:"app.jsx"},code:'async function $main(){let n=0;const draw=()=>$render($element.createElement("button",{onClick:()=>{n++;draw()}},[n]));draw()}'}}});
  assert.equal(sent[0].type,"frame");assert.equal(sent[1].type,"ready");
  const f=sent[0].frame;
  await receive({data:{type:"event",id:"one",event:{revision:f.revision,id:f.tree.events.onClick,kind:"onClick"}}});
  assert.equal(sent[2].frame.tree.children[0],"1");assert.equal(sent[3].accepted,true);
  await receive({data:{type:"ping"}});assert.equal(sent.at(-1).type,"pong");
  await receive({data:{type:"close"}});assert.equal(sent.at(-1).type,"closed");
});
test("preview worker does not grant native methods",async()=>{
  const sent=[];let receive;
  const scope={postMessage:value=>sent.push(JSON.parse(value)),addEventListener:(_type,fn)=>{receive=fn}};
  interfaceWorkerBootstrap(launchInterface,scope);
  await receive({data:{type:"start",prepared:{ok:true,interface:{entry:"app.jsx"},code:'async function $main(){await $ui.request("calendar.read");}'}}});
  assert.equal(sent.at(-1).type,"error");
});

test("host RPC round trip and default deny",async()=>{const sent=[];let receive;const scope={postMessage:value=>sent.push(JSON.parse(value)),addEventListener:(_type,fn)=>{receive=fn}};interfaceWorkerBootstrap(launchInterface,scope);const starting=receive({data:{type:"start",methods:["ui.close"],prepared:{ok:true,interface:{entry:"app.jsx"},code:'async function $main(){const answer=await $ui.close();$render($element.createElement("text",{},[answer]))}'}}});await Promise.resolve();const call=sent.find(m=>m.type==="rpc");assert.equal(call.method,"ui.close");await receive({data:{type:"rpc-result",id:call.id,ok:true,value:"closed"}});await starting;assert.equal(sent.find(m=>m.type==="frame").frame.tree.children[0],"closed");await receive({data:{type:"close"}})});

test("close during startup cancels RPC and suppresses late frames and ready",async()=>{
  const sent=[];let receive;
  const scope={postMessage:value=>sent.push(JSON.parse(value)),addEventListener:(_type,fn)=>{receive=fn}};
  interfaceWorkerBootstrap(launchInterface,scope);
  const starting=receive({data:{type:"start",methods:["storage.getString"],prepared:{ok:true,interface:{entry:"app.jsx"},code:'async function $main(){try{await $storage.getString("key")}catch{};$render("late")}'}}});
  await Promise.resolve();const call=sent.find(m=>m.type==="rpc");assert.equal(call.method,"storage.getString");
  await receive({data:{type:"close"}});
  await receive({data:{type:"rpc-result",id:call.id,ok:true,value:"secret"}});
  await starting;
  assert.equal(sent.filter(m=>m.type==="closed").length,1);
  assert.equal(sent.some(m=>["frame","ready","error"].includes(m.type)),false);
});

test("pause during startup cancels RPC and persists until resume",async()=>{
  const sent=[];let receive;
  const scope={postMessage:value=>sent.push(JSON.parse(value)),addEventListener:(_type,fn)=>{receive=fn}};
  interfaceWorkerBootstrap(launchInterface,scope);
  const starting=receive({data:{type:"start",methods:["storage.getString"],prepared:{ok:true,interface:{entry:"app.jsx"},code:'async function $main(){try{await $storage.getString("key")}catch{};try{await $storage.getString("second")}catch{};$render($element.createElement("button",{onClick:()=>{}},[]))}'}}});
  await Promise.resolve();const call=sent.find(m=>m.type==="rpc");
  await receive({data:{type:"pause"}});await starting;
  assert.equal(sent.filter(m=>m.type==="rpc").length,1);
  await receive({data:{type:"rpc-result",id:call.id,ok:true,value:"stale"}});
  const f=sent.find(m=>m.type==="frame").frame,event={revision:f.revision,id:f.tree.events.onClick,kind:"onClick"};
  await receive({data:{type:"event",id:"paused",event}});
  assert.equal(sent.at(-1).accepted,false);
  await receive({data:{type:"resume"}});
  await receive({data:{type:"event",id:"active",event}});
  assert.equal(sent.at(-1).accepted,true);
  await receive({data:{type:"close"}});
});
