// Build an engine-neutral persistent JSX session bundle for native JS engines.
// The native host must provide its own guarded evaluator, system API adapter,
// installation authorization, serial execution lane and native renderer.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const moduleBody=file=>fs.readFileSync(path.join(root,"src",file),"utf8")
 .replace(/^import[^;]+;\n/gm,"").replace(/^export \{[^}]*\}[^;]*;\n/gm,"").replace(/^export (const|function|async function|class) /gm,"$1 ");
export function buildNativeSessionSource(){
 const modules=["packageFiles.js","interface/contract.js","interface/payload.js","interface/session.js","interface/launch.js","interface/nativeDriver.js","interface/quickjsHost.js"].map(moduleBody).join("\n");
 return "// Generated; do not edit. Native JSX session core.\n(function(){\n"+modules+"\nObject.defineProperty(globalThis,\"ScriptWidgetInterfaceCore\",{value:Object.freeze({beginInterface,createNativeInterfaceDriver,installQuickJSInterface}),writable:false,configurable:false});\n})();\n";
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 const output=path.resolve(root,"../../Shared/ScriptWidgetRuntime/Resource/interface-core.js");
 const source=buildNativeSessionSource();
 if(process.argv.includes("--check")){
  if(fs.readFileSync(output,"utf8")!==source)throw Error("interface-core.js is stale");
 }else fs.writeFileSync(output,source);
}
