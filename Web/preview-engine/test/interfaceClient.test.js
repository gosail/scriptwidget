import test from "node:test";
import assert from "node:assert/strict";
import { createPreviewSandbox } from "../src/browser/client.js";

test("interface coalesces adjacent inputs, cancels queued actions on pause, and resumes",async()=>{
  const previousWindow=globalThis.window,previousDocument=globalThis.document;
  const sent=[];let listener;
  const iframe={setAttribute(){},style:{},addEventListener(){},remove(){},contentWindow:{postMessage(m){sent.push(m)}}};
  globalThis.document={createElement:()=>iframe,body:{appendChild(){}}};
  globalThis.window={addEventListener(_,fn){listener=fn},removeEventListener(){}};
  let sandbox;
  try{
    sandbox=createPreviewSandbox({assetTexts:{},container:document.body});
    const receive=data=>listener({source:iframe.contentWindow,origin:"null",data});
    receive({type:"ready"});
    const opening=sandbox.openInterface({files:{},onFrame(){}});
    await Promise.resolve();
    const id=sent.find(m=>m.type==="interface-open").id;
    receive({type:"interface-ready",id});
    const handle=await opening;
    const event=(kind,value=null,id="e1")=>({id,kind,revision:1,value});
    const finish=(message,accepted=true)=>receive({type:"interface-event-result",id,eventID:message.eventID,accepted});
    const dispatched=()=>sent.filter(m=>m.type==="interface-event");
    const first=handle.dispatch(event("onClick"));
    const obsolete=handle.dispatch(event("onInput","a"));
    const latest=handle.dispatch(event("onInput","ab"));
    assert.equal(await obsolete,false);
    const barrier=handle.dispatch(event("onSubmit",null,"e2"));
    const later=handle.dispatch(event("onInput","abc"));
    finish(dispatched()[0]);assert.equal(await first,true);
    assert.equal(dispatched()[1].event.value,"ab");
    finish(dispatched()[1]);assert.equal(await latest,true);
    assert.equal(dispatched()[2].event.kind,"onSubmit");
    handle.pause();
    assert.equal(await later,false);
    // Even an accepted result racing with pause belongs to the previous epoch.
    finish(dispatched()[2],true);assert.equal(await barrier,false);
    assert.equal(await handle.dispatch(event("onClick")),false);
    handle.resume();assert.equal(dispatched().length,3);
    const resumed=handle.dispatch(event("onClick"));
    finish(dispatched()[3]);assert.equal(await resumed,true);
  }finally{
    sandbox?.destroy();
    if(previousWindow===undefined)delete globalThis.window;else globalThis.window=previousWindow;
    if(previousDocument===undefined)delete globalThis.document;else globalThis.document=previousDocument;
  }
});

test("sandbox pauses a not-yet-started interface and does not send open until resume",async()=>{
  const previousWindow=globalThis.window,previousDocument=globalThis.document;
  const sent=[];let listener;
  const iframe={setAttribute(){},style:{},addEventListener(){},remove(){},contentWindow:{postMessage(m){sent.push(m)}}};
  globalThis.document={createElement:()=>iframe,body:{appendChild(){}}};
  globalThis.window={addEventListener(_,fn){listener=fn},removeEventListener(){}};
  let sandbox;
  try{
    sandbox=createPreviewSandbox({assetTexts:{},container:document.body});
    sandbox.pauseInterface();
    const opening=sandbox.openInterface({files:{},onFrame(){}});
    const receive=data=>listener({source:iframe.contentWindow,origin:"null",data});
    receive({type:"ready"});await Promise.resolve();
    assert.equal(sent.some(m=>m.type==="interface-open"),false);
    sandbox.resumeInterface();
    const id=sent.find(m=>m.type==="interface-open").id;
    sandbox.pauseInterface();
    assert.equal(sent.at(-1).type,"interface-pause");
    receive({type:"interface-ready",id});const handle=await opening;
    assert.equal(await handle.dispatch({revision:1,id:"e1",kind:"onClick"}),false);
    sandbox.resumeInterface();assert.equal(sent.at(-1).type,"interface-resume");
    handle.close();
  }finally{
    sandbox?.destroy();
    if(previousWindow===undefined)delete globalThis.window;else globalThis.window=previousWindow;
    if(previousDocument===undefined)delete globalThis.document;else globalThis.document=previousDocument;
  }
});

test("parent RPC bridge validates payloads, rejects replay and ignores foreign frames",async()=>{
  const previousWindow=globalThis.window,previousDocument=globalThis.document;
  const sent=[],calls=[];let listener;
  const iframe={setAttribute(){},style:{},addEventListener(){},remove(){},contentWindow:{postMessage(m){sent.push(m)}}};
  globalThis.document={createElement:()=>iframe,body:{appendChild(){}}};
  globalThis.window={addEventListener(_,fn){listener=fn},removeEventListener(){}};
  let sandbox;
  try{
    sandbox=createPreviewSandbox({assetTexts:{},container:document.body});
    const receive=(data,source=iframe.contentWindow)=>listener({source,origin:"null",data});
    receive({type:"ready"});
    const opening=sandbox.openInterface({files:{},onFrame(){},rpc:{"storage.setString":args=>{calls.push(args);return args[0]==="large"?"雪".repeat(180000):true}}});
    await Promise.resolve();
    const id=sent.find(m=>m.type==="interface-open").id;
    receive({type:"interface-ready",id});await opening;
    const rpc=(rpcID,args,source)=>receive({type:"interface-rpc",id,rpcID,method:"storage.setString",args},source);
    const result=rpcID=>sent.find(m=>m.type==="interface-rpc-result"&&m.rpcID===rpcID);
    rpc("rpc-1",["key","value"],{});assert.equal(calls.length,0);
    rpc("rpc-1",JSON.parse('{"__proto__":1}'));assert.equal(calls.length,0);assert.equal(result("rpc-1").ok,false);
    rpc("rpc-2",["key","雪".repeat(180000)]);assert.equal(calls.length,0);assert.equal(result("rpc-2").ok,false);
    rpc("rpc-3",["key","value"]);await Promise.resolve();assert.equal(result("rpc-3").ok,true);
    rpc("rpc-3",["key","replay"]);assert.equal(calls.length,1);
    rpc("rpc-4",["large","value"]);await Promise.resolve();assert.equal(result("rpc-4").ok,false);
    assert.equal(calls.length,2);
  }finally{
    sandbox?.destroy();
    if(previousWindow===undefined)delete globalThis.window;else globalThis.window=previousWindow;
    if(previousDocument===undefined)delete globalThis.document;else globalThis.document=previousDocument;
  }
});
