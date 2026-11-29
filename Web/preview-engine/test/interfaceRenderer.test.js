import test from "node:test";
import { createInterfaceRenderer } from "../src/interface/renderer.js";

function fakeDocument(){
  class Node{
    constructor(tag,text=""){this.tagName=tag;this.textContent=text;this.style={};this.childNodes=[];this.listeners={};this.attributes={};this.parentNode=null}
    appendChild(node){return this.insertBefore(node,null)}
    insertBefore(node,before){node.remove();const i=before===null?this.childNodes.length:this.childNodes.indexOf(before);this.childNodes.splice(i,0,node);node.parentNode=this;return node}
    remove(){if(this.parentNode){const a=this.parentNode.childNodes;a.splice(a.indexOf(this),1);this.parentNode=null}}
    removeAttribute(name){delete this.attributes[name]}
    replaceChildren(...nodes){this.childNodes=[];for(const n of nodes)this.appendChild(n)}
    addEventListener(name,fn){this.listeners[name]=fn}
    setAttribute(name,value){this.attributes[name]=value}
  }
  return {createElement:tag=>new Node(tag),createTextNode:text=>new Node("#text",text),createDocumentFragment:()=>new Node("#fragment")};
}

test("render text as data and dispatch typed input", ()=>{const doc=fakeDocument(),root=doc.createElement("root"),events=[];const r=createInterfaceRenderer({root,document:doc,dispatch:e=>events.push(e)});r.render({revision:1,tree:{tag:"vstack",props:{spacing:12},children:[{tag:"text",children:["<script>bad</script>"]},{tag:"textfield",props:{value:"old"},events:{onInput:"1:0"}}]}});const stack=root.childNodes[0];if(stack.childNodes[0].childNodes[0].textContent!=="<script>bad</script>")throw Error("text changed");const input=stack.childNodes[1];input.value="new";input.listeners.input({stopPropagation(){}});if(events[0].value!=="new")throw Error("input event");r.close();if(root.childNodes.length)throw Error("close failed")});

test("reject stale revisions and unsupported markup", ()=>{const doc=fakeDocument(),root=doc.createElement("root"),r=createInterfaceRenderer({root,document:doc,dispatch:()=>{}});r.render({revision:1,tree:"first"});if(r.render({revision:1,tree:"stale"}))throw Error("stale accepted");for(const tag of ["script","iframe","constructor"]){let denied=false;try{r.render({revision:2,tree:{tag}})}catch{denied=true}if(!denied)throw Error("unsafe tag accepted")}if(root.childNodes[0].textContent!=="first")throw Error("old view destroyed")});

test("WebView requires adapter and releases resources", ()=>{const doc=fakeDocument(),root=doc.createElement("root");let calls=0,closes=0;const r=createInterfaceRenderer({root,document:doc,dispatch:()=>{},createWebView:()=>{calls++;return{close(){closes++}}}});let denied=false;try{r.render({revision:1,tree:{tag:"webview",props:{src:"../secret.html"}}})}catch{denied=true}if(!denied||calls)throw Error("unsafe path accepted");r.render({revision:1,tree:{tag:"webview",props:{html:"<p>hello</p>"}}});r.render({revision:2,tree:"new"});if(calls!==1||closes!==1)throw Error("resource leak");const noAdapter=createInterfaceRenderer({root,document:doc,dispatch:()=>{}});denied=false;try{noAdapter.render({revision:1,tree:{tag:"webview",props:{html:"hello"}}})}catch{denied=true}if(!denied)throw Error("unsafe fallback")});

test("preserve input and unchanged WebView across rerenders",()=>{const doc=fakeDocument(),root=doc.createElement("root");let opens=0,closes=0;const r=createInterfaceRenderer({root,document:doc,dispatch:()=>{},createWebView:()=>{opens++;return{close(){closes++}}}});const tree={tag:"vstack",children:[{tag:"textfield",props:{key:"input",value:"x"}},{tag:"webview",props:{key:"web",html:"<p>static</p>"}}]};r.render({revision:1,tree});const input=root.childNodes[0].childNodes[0];input.value="draft";r.render({revision:2,tree});if(input!==root.childNodes[0].childNodes[0]||input.value!=="draft"||opens!==1||closes!==0)throw Error("state lost");r.close();if(closes!==1)throw Error("leak")});

test("failed WebView mount releases earlier handles",()=>{const doc=fakeDocument(),root=doc.createElement("root");let closes=0;const r=createInterfaceRenderer({root,document:doc,dispatch:()=>{},createWebView:({html})=>{if(html==="bad")throw Error("mount");return{close(){closes++}}}});let failed=false;try{r.render({revision:1,tree:[{tag:"webview",props:{html:"ok"}},{tag:"webview",props:{html:"bad"}}]})}catch{failed=true}if(!failed||closes!==1||root.childNodes.length!==0)throw Error("partial mount leak")});

test("late input acknowledgement cannot overwrite newer local input",()=>{const doc=fakeDocument(),root=doc.createElement("root"),events=[];const r=createInterfaceRenderer({root,document:doc,dispatch:e=>{events.push(e);return new Promise(()=>{})}});const tree=value=>({tag:"textfield",props:{value},events:{onInput:"e1"}});r.render({revision:1,tree:tree("")});const input=root.childNodes[0];input.value="a";input.listeners.input({stopPropagation(){}});input.value="abc";input.listeners.input({stopPropagation(){}});r.render({revision:2,tree:tree("a"),inputAck:{id:"e1",sequence:events[0].inputSequence}});if(input.value!=="abc")throw Error("old input overwrote draft");r.render({revision:3,tree:tree("ABC"),inputAck:{id:"e1",sequence:events[1].inputSequence}});if(input.value!=="ABC")throw Error("latest acknowledgement ignored");r.close()});
test("submit button opts into native form submission",()=>{const doc=fakeDocument(),root=doc.createElement("root"),r=createInterfaceRenderer({root,document:doc,dispatch:()=>true});r.render({revision:1,tree:{tag:"form",children:[{tag:"button",props:{type:"submit"},children:["Save"]}]}});if(root.childNodes[0].childNodes[0].type!=="submit")throw Error("submit type missing");r.close()});

test("rejected latest input unlocks controlled state without unlocking a newer draft",async()=>{
  const doc=fakeDocument(),root=doc.createElement("root"),pending=[];
  const r=createInterfaceRenderer({root,document:doc,dispatch:()=>new Promise(resolve=>pending.push(resolve))});
  const tree=value=>({tag:"textfield",props:{value},events:{onInput:"e1"}});
  r.render({revision:1,tree:tree("initial")});
  const input=root.childNodes[0],edit=value=>{input.value=value;input.listeners.input({stopPropagation(){}})};
  edit("a");edit("ab");pending[0](false);await Promise.resolve();
  r.render({revision:2,tree:tree("stale")});if(input.value!=="ab")throw Error("older rejection unlocked newer input");
  pending[1](false);await Promise.resolve();
  r.render({revision:3,tree:tree("reset")});if(input.value!=="reset")throw Error("rejected input locked subsequent controlled update");
  r.close();
});

test("removed form field name no longer submits under stale metadata",()=>{
  const doc=fakeDocument(),root=doc.createElement("root"),r=createInterfaceRenderer({root,document:doc,dispatch:()=>true});
  r.render({revision:1,tree:{tag:"textfield",props:{name:"old",key:"field"}}});
  const input=root.childNodes[0];
  // Model DOM attribute reflection explicitly in this minimal fake.
  input.attributes.name=input.name;
  r.render({revision:2,tree:{tag:"textfield",props:{key:"field"}}});
  if(root.childNodes[0]!==input||Object.hasOwn(input.attributes,"name"))throw Error("stale form name");
  r.close();
});
