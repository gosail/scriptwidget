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
