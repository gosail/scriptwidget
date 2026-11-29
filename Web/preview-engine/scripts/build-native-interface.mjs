// Generate the app-only, offline native interface page from canonical sources.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSandboxSources, sandboxPolicy } from "./build-browser.mjs";
import { sandboxFrame } from "../src/browser/sandboxFrame.js";
import { nativeInterfaceHost } from "../src/interface/nativeHost.js";

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const moduleBody=file=>fs.readFileSync(path.join(root,"src",file),"utf8")
 .replace(/^import[^;]+;\n/gm,"").replace(/^export \{[^}]*\}[^;]*;\n/gm,"").replace(/^export (const|function|async function|class) /gm,"$1 ");
const literal=value=>JSON.stringify(value).replace(/<\//g,"<\\/").replace(/<!--/g,"<\\!--");
export function buildNativeInterfaceHTML(){
 const {compilerWorkerSource,interfaceWorkerSource}=buildSandboxSources();
 const sandboxDocument=`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${sandboxPolicy}"></head><body><script>(${sandboxFrame.toString()})(${literal(compilerWorkerSource)}, "", ${literal(interfaceWorkerSource)});</script></body></html>`;
 const body=["contract.js","packageFiles.js","interface/payload.js","browser/client.js","interface/renderer.js","interface/packageWebView.js"].map(moduleBody).join("\n");
 const script=(body+"\n("+nativeInterfaceHost.toString()+")("+literal(sandboxDocument)+");").replace(/<\/script/gi,"<\\/script");
 return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; frame-src about: blob: 'self'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src data:; base-uri 'none'; form-action 'none'"><style>:root{color-scheme:light dark;font:16px system-ui}body{margin:0;background:Canvas;color:CanvasText}#interface{min-height:100dvh;display:flex;flex-direction:column;box-sizing:border-box;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}#status{padding:1rem;white-space:pre-wrap}input,button,select,textarea{font:inherit;box-sizing:border-box}button{min-height:36px}</style></head><body><div id="status" role="status">Starting…</div><main id="interface"></main><script>${script}</script></body></html>\n`;
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 const html=buildNativeInterfaceHTML();
 const output=path.resolve(root,"../../Shared/ScriptWidgetRuntime/Resource/interface-host.html");
 if(process.argv.includes("--check")){
  if(fs.readFileSync(output,"utf8")!==html)throw new Error("interface-host.html is stale; run node Web/preview-engine/scripts/build-native-interface.mjs");
 }else fs.writeFileSync(output,html);
}
