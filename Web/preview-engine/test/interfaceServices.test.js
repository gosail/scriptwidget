import test from "node:test";
import assert from "node:assert/strict";
import { launchInterface } from "../src/interface/launch.js";

test("interface file snapshot is synchronous and owner storage is async and allowlisted",async()=>{
 const frames=[],calls=[];
 const prepared={ok:true,interface:{entry:"app.jsx"},fileSnapshot:{"data.json":'{"n":3}',"__build/private.json":'{"secret":1}'},code:'async function $main(){const n=$file.readJSON("data.json").n;const hidden=$file.exists("__build/private.json");const data=await $storage.getString("k");$render($element.createElement("text",{},[n,hidden?"bad":data]));}'};
 const s=await launchInterface({
   prepared,
   evaluate:(code,g)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(g),code)(...Object.values(g)),
   methods:["storage.getString"],invoke:async(m,args)=>{calls.push([m,args]);return "shared"},publish:f=>frames.push(f)
 });
 assert.equal(frames[0].tree.children.join(","),"3,shared");
 assert.equal(calls[0][0],"storage.getString");assert.equal(calls[0][1][0],"k");
 await s.close();
});
