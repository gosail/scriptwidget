import test from "node:test";
import { createCompiler } from "../src/compiler.js";
import { newManifest } from "../src/package/manifest.js";
import { prepareInterface } from "../src/interface/prepare.js";

test("compiler cache has bounded entry count and refreshes recently used entries",()=>{
  let calls=0;const compiler=createCompiler(source=>{calls++;return source});
  for(let i=0;i<64;i++)compiler.transform(String(i));
  compiler.transform("0");compiler.transform("new");compiler.transform("0");
  if(calls!==65)throw Error("recent source evicted");
  compiler.transform("1");if(calls!==66)throw Error("oldest source retained");
});

test("compiler cache skips oversized values rather than retaining them",()=>{
  let calls=0;const big="x".repeat(17*1024*1024),compiler=createCompiler(()=>{calls++;return big});
  compiler.transform("a");compiler.transform("a");if(calls!==2)throw Error("oversized compilation cached");
});

test("interface preflight rejects aggregate file budget before Babel and excludes private modules",()=>{
  const files={"widget.json":JSON.stringify({...newManifest("Interface example"),interface:{entry:"app.jsx"}}),"main.jsx":"widget","app.jsx":"app",
    ".secret.js":"private","__compiled/old.js":"compiled","__build/cache.js":"cache","lib/shared.js":"shared"};
  let inputs=[];const compiler=createCompiler(source=>{inputs.push(source);return source});
  const result=prepareInterface(compiler,files);
  if(!result.ok||inputs.length!==2||Object.keys(result.imports).join()!=="lib/shared.js"||Object.hasOwn(result.fileSnapshot,".secret.js"))throw Error("unsafe compile inventory: "+JSON.stringify(result.error));
  const bad={...files,"data.txt":"雪".repeat(800000)};
  inputs=[];if(prepareInterface(compiler,bad).ok||inputs.length)throw Error("resource check followed compilation");
});
