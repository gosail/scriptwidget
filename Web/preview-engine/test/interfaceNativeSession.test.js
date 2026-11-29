import test from "node:test";
import { beginInterface } from "../src/interface/launch.js";

test("native engine adapter starts and dispatches without browser globals",async()=>{
  const frames=[];
  const evaluate=(code,globals)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(globals),code)(...Object.values(globals));
  const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:'async function $main(){let n=0;const draw=()=>$render($element.createElement("button",{onClick:()=>{n++;draw()}},[n]));draw()}'},
    evaluate,publish:frame=>frames.push(frame),invoke:async()=>null});
  if(await ready!==session)throw Error("wrong session");
  const first=frames[0];if(first.tree.children[0]!=="0")throw Error("wrong initial tree");
  if(!await session.dispatch({revision:first.revision,id:first.tree.events.onClick,kind:"onClick"}))throw Error("dispatch rejected");
  if(frames[1].tree.children[0]!=="1")throw Error("state not persistent");
  await session.close();
});

test("native engine adapter can cancel pending startup before ready",async()=>{
  const frames=[];
  const evaluate=(code,globals)=>new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(globals),code)(...Object.values(globals));
  const {session,ready}=beginInterface({prepared:{ok:true,interface:{entry:"app.jsx"},code:'async function $main(){await $storage.getString("key");$render("late")}'},
    evaluate,publish:frame=>frames.push(frame),methods:["storage.getString"],invoke:()=>new Promise(()=>{})});
  const rejected=ready.then(()=>false,()=>true);
  await session.close();
  if(!await rejected||frames.length!==0)throw Error("late startup frame accepted");
});
