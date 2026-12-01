import test from "node:test";
import assert from "node:assert/strict";
import { nodeCompiler } from "../src/node.js";
import { newManifest } from "../src/package/manifest.js";
import { prepareInterface } from "../src/interface/prepare.js";
import { launchInterface } from "../src/interface/launch.js";

const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
// Trusted fixtures only. This is not a production sandbox.
const evaluate=(code,globals)=>new AsyncFunction(...Object.keys(globals),code)(...Object.values(globals));
const files=(source,patch={})=>({"widget.json":JSON.stringify({...newManifest("Interface example"),interface:{entry:"app.jsx"},...patch}),"main.jsx":"throw new Error('wrong entry')","app.jsx":source});

test("bundled Babel compiles app.jsx and keeps callbacks live",async()=>{
  const prepared=prepareInterface(nodeCompiler(),files('let count=0;const draw=()=>$render(<vstack><text>{count}</text><button onClick={()=>{count++;draw()}}>Add</button></vstack>);draw();'));
  assert.equal(prepared.ok,true,JSON.stringify(prepared.error));
  const frames=[];const s=await launchInterface({prepared,evaluate,route:{path:"/counter",params:{from:"widget"}},publish:f=>frames.push(f),invoke:async()=>null});
  try{const f=frames[0],button=f.tree.children[1];assert.equal(await s.dispatch({revision:f.revision,id:button.events.onClick,kind:"onClick"}),true);assert.equal(frames[1].tree.children[0].children[0],"1");assert.equal(s.globals.$ui.getPath(),"/counter");}finally{s.close()}
});
test("reject disabled malformed or alias entry before compiler",()=>{
  const compiler=new Proxy({}, {get(){throw Error("compiler must not run")}});
  for(const patch of [{interface:undefined},{interface:null},{interface:{entry:"app.html"}},{unknownField:true},{entry:"app.jsx"},{minimumRuntimeVersion:"99.0"}])assert.equal(prepareInterface(compiler,files("",patch)).ok,false);
  assert.equal(prepareInterface(compiler,{...files(""),"./app.jsx":"bad"}).ok,false);
  assert.equal(prepareInterface(compiler,{...files(""),"App.jsx":"bad"}).ok,false);
});
test("startup error and missing render reject",async()=>{
  for(const source of ["throw new Error('broken')","let n=1;"]){const prepared=prepareInterface(nodeCompiler(),files(source));assert.equal(prepared.ok,true);await assert.rejects(launchInterface({prepared,evaluate,publish:()=>{},invoke:async()=>null}));}
});

test("bundled JSX factory supports fragments and function components",async()=>{const prepared=prepareInterface(nodeCompiler(),files('function Item({name}){return <text>{name}</text>} $render(<><Item name="Hello"/><text>World</text></>);'));assert.equal(prepared.ok,true);const frames=[];const s=await launchInterface({prepared,evaluate,publish:f=>frames.push(f),invoke:async()=>null});try{assert.equal(frames[0].tree[0].children[0],"Hello");assert.equal(frames[0].tree[1].children[0],"World")}finally{await s.close()}});

test("app.jsx imports only compiled package modules",async()=>{const input={...files('$render(<text>{$import("lib/shared.jsx") ? "yes" : "no"}</text>);'),"lib/shared.jsx":"function hello(){return <text>shared</text>}"};const prepared=prepareInterface(nodeCompiler(),input);assert.equal(prepared.ok,true);assert.equal(prepared.imports["lib/shared.jsx"].ok,true);assert.equal(prepared.imports["main.jsx"],undefined);assert.equal(prepared.imports["app.jsx"],undefined);let imports=0;const s=await launchInterface({prepared,evaluate,evaluateImport:code=>{imports++;assert.match(code,/ScriptWidget.createElement/)},publish:()=>{},invoke:async()=>null});try{assert.equal(imports,1)}finally{await s.close()}});
