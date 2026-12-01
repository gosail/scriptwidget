import test from "node:test";
import assert from "node:assert/strict";
import { sandboxFrame } from "../src/browser/sandboxFrame.js";

test("interface frame suspends heartbeat and action deadlines, rejects paused RPC and resumes",async()=>{
  const workers=[],sent=[],timers=new Map();let now=0,serial=0,listener;
  class FakeWorker {
    constructor(){this.messages=[];workers.push(this)}
    postMessage(m){this.messages.push(m)}
    terminate(){this.terminated=true}
  }
  const parent={postMessage(m){sent.push(m)}};
  const fakeWindow={parent,addEventListener(type,fn){if(type==="message")listener=fn}};
  const schedule=(fn,ms,interval=false)=>{const id=++serial;timers.set(id,{fn,ms,interval});return id};
  const clear=id=>timers.delete(id);
  // Evaluate the same function source that is inlined in the generated host,
  // using controlled Worker, clock and timer implementations.
  const invoke=Function("window","Worker","URL","Blob","performance","setTimeout","clearTimeout","setInterval","clearInterval",
    "return ("+sandboxFrame.toString()+")")(
      fakeWindow,FakeWorker,{createObjectURL:()=>("blob:"+ ++serial),revokeObjectURL(){}},class{},
      {now:()=>now},(fn,ms)=>schedule(fn,ms),clear,(fn,ms)=>schedule(fn,ms,true),clear);
  invoke("compiler","executor","interface");
  const receive=data=>listener({source:parent,origin:"null",data});
  const init=receive({type:"init",babel:"test"});
  workers[0].onmessage({data:{type:"ready"}});await init;
  await receive({type:"interface-open",id:"ui-1",files:{},methods:["storage.getString"]});
  await Promise.resolve();
  const compile=workers[0].messages.find(m=>m.type==="prepareInterface");
  workers[0].onmessage({data:{type:"prepared",id:compile.id,prepared:{ok:true,code:"",interface:{entry:"app.jsx"}}}});
  await Promise.resolve();await Promise.resolve();
  const worker=workers[1];assert.ok(worker);
  const out=value=>worker.onmessage({data:JSON.stringify(value)});
  out({type:"ready"});
  await receive({type:"interface-event",id:"ui-1",eventID:"e1",event:{}});
  await receive({type:"interface-pause",id:"ui-1"});
  assert.equal([...timers.values()].some(t=>!t.interval),false);
  now=25000;
  for(const t of timers.values())if(t.interval)t.fn();
  assert.equal(worker.terminated,undefined);
  out({type:"rpc",id:"rpc-1",method:"storage.getString",args:["key"]});
  assert.ok(worker.messages.some(m=>m.type==="rpc-result"&&m.ok===false));
  await receive({type:"interface-event",id:"ui-1",eventID:"e2",event:{}});
  assert.ok(sent.some(m=>m.eventID==="e2"&&m.accepted===false));
  await receive({type:"interface-resume",id:"ui-1"});
  assert.ok([...timers.values()].some(t=>!t.interval&&t.ms===5050));
  out({type:"event-result",id:"e1",accepted:false});
  assert.equal([...timers.values()].some(t=>!t.interval),false);
});
