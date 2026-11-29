import test from "node:test";
import assert from "node:assert/strict";
import { newManifest, decodeManifest, validateManifest } from "../src/package/manifest.js";
import { exportPackage, importPackage } from "../src/package/index.js";

test("optional interface is canonical, strict and preserves legacy packages",()=>{
 const base=newManifest("Test");
 const paths=["main.jsx","app.jsx"];
 assert.equal(validateManifest(base,paths).valid,true);
 const enabled={...base,interface:{entry:"app.jsx"}};
 assert.equal(validateManifest(decodeManifest(JSON.stringify(enabled)).manifest,paths).valid,true);
 for(const i of [null,{entry:"app.html"},{entry:"app.jsx",presentation:null},{entry:"app.jsx",unknown:true}])assert.ok(decodeManifest(JSON.stringify({...base,interface:i})).error);
 assert.equal(validateManifest(enabled,["main.jsx"]).valid,false);
 assert.equal(validateManifest(enabled,["main.jsx","app.jsx","App.jsx"]).valid,false);
 assert.equal(validateManifest({...enabled,entry:"app.jsx"},paths).valid,false);
});

test("interface package archive preserves HTML and CSS as text",async()=>{
 const files={"widget.json":JSON.stringify({...newManifest("Interface archive"),interface:{entry:"app.jsx"}}),"main.jsx":"$render(<text>widget</text>);","app.jsx":"$render(<webview src='assets/index.html'/>);","assets/index.html":"<p>Hello</p>","assets/main.css":"p{color:red}"};
 const exported=exportPackage(files);
 assert.ok(exported.bytes,exported.error);
 const imported=await importPackage(exported.bytes);
 assert.ok(imported.files,imported.error);
 assert.equal(imported.manifest.interface.entry,"app.jsx");
 assert.equal(imported.files["assets/index.html"],files["assets/index.html"]);
 assert.equal(imported.files["assets/main.css"],files["assets/main.css"]);
});
