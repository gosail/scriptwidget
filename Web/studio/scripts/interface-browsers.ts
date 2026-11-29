// Actual browser integration: bundled Babel -> opaque iframe -> persistent
// Worker -> host RPC -> DOM reconciliation. No device APIs are granted.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit, type BrowserType } from "playwright";
import { serveDirectory } from "../../preview-engine/scripts/lib/chrome.mjs";

const engine=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../../preview-engine");
const browsers:Record<string,BrowserType>={chromium,firefox,webkit};
const requested=process.argv.slice(2).length?process.argv.slice(2):Object.keys(browsers);
const nativeHTML=fs.readFileSync(path.resolve(engine,"../../Shared/ScriptWidgetRuntime/Resource/interface-host.html"));
const server=await serveDirectory(engine,{
 "/__interface-test.html":{type:"text/html",body:Buffer.from("<!doctype html><html><body><main id='test'></main></body></html>")},
 "/__interface-native.html":{type:"text/html",body:nativeHTML}
});
let failed=false;
try {
 for(const name of requested){
  const type=browsers[name];if(!type)throw Error("Unknown browser: "+name);
  const browser=await type.launch();
  try{
   const page=await browser.newPage();
   const requests:string[]=[];
   page.on("request",r=>{if(!r.url().startsWith(server.origin)&&!r.url().startsWith("blob:")&&!r.url().startsWith("data:"))requests.push(r.url())});
   await page.goto(server.origin+"/__interface-test.html");
   const result=await page.evaluate(async()=>{
    const clientPath="/src/browser/client.js",manifestPath="/src/package/manifest.js",rendererPath="/src/interface/renderer.js",sourcesPath="/dist/sandbox-sources.js";
    const {createPreviewSandbox}=await import(clientPath);
    const {newManifest}=await import(manifestPath);
    const {createInterfaceRenderer}=await import(rendererPath);
    const {sandboxDocument}=await import(sourcesPath);
    const sandbox=createPreviewSandbox({sandboxDocument,assetBaseURL:new URL("/dist/assets/",location.href)});
    const root=document.getElementById("test")!;
    const files={"widget.json":JSON.stringify({...newManifest("Integration"),interface:{entry:"app.jsx"}}),"main.jsx":"throw Error('wrong entry')",
     "data.json":'{"count":2}',"app.jsx":`let count=$file.readJSON("data.json").count;let draft="";let stored=await $storage.getString("key");const draw=()=>$render(<vstack><text>{stored}</text><text>{count}</text><textfield key="draft" value={draft} onInput={async value=>{await $storage.setString("key",value);draft=value;draw()}}/><button onClick={()=>{count++;draw()}}>Add</button></vstack>);draw();`};
    let handle:any, calls:string[]=[];
    const renderer=createInterfaceRenderer({root,dispatch:(event:unknown)=>handle?.dispatch(event)??false});
    let problem="";
    handle=await sandbox.openInterface({files,onFrame:(frame:unknown)=>renderer.render(frame),onError:(message:string)=>{problem=message},
     rpc:{"storage.getString":()=> "shared","storage.setString":async(args:unknown)=>{const value=(args as string[])[1];calls.push(value);await new Promise(r=>setTimeout(r,80));return true}}});
    const input=root.querySelector("input")!;
    const button=root.querySelector("button")!;
    if(!root.textContent?.includes("shared2"))throw Error("first render incorrect");
    input.value="a";input.dispatchEvent(new InputEvent("input",{bubbles:true}));
    input.value="abc";input.dispatchEvent(new InputEvent("input",{bubbles:true}));
    await new Promise(r=>setTimeout(r,120));
    if(input.value!=="abc")throw Error("late render overwrote draft");
    await new Promise(r=>setTimeout(r,200));
    if(root.querySelector("input")!==input||input.value!=="abc"||calls.join(",")!=="a,abc")throw Error("input queue/state failed");
    button.click();await new Promise(r=>setTimeout(r,150));
    if(!root.textContent?.includes("shared3")||problem)throw Error(problem||"button update failed");
    handle.close();renderer.close();sandbox.destroy();
    return {calls,passed:true};
   });
   if(!result.passed)throw Error("Interface check failed");
   // The app-only host uses the same generated page and real Babel.
   await page.goto(server.origin+"/__interface-native.html");
   const nativeReady=await page.evaluate(async()=>{
    const manifestPath="/src/package/manifest.js";
    // The generated host intentionally has connect-src none. Its compiler
    // and package data are passed in by a native host, not fetched here.
    return typeof (window as any).__swLaunchInterface==="function";
   });
   if(!nativeReady)throw Error("Generated native host did not initialize");
   if(requests.length)throw Error("Unexpected external request: "+requests[0]);
   console.log(name+": app.jsx integration passed");
  }catch(error){failed=true;console.error(name,error)}
  finally{await browser.close()}
 }
}finally{server.close()}
if(failed)process.exitCode=1;
