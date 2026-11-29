import { runtimeContract } from "../contract.js";
import { copyJSON } from "../interface/payload.js";

/// Parent-page API for the sandboxed preview runtime. User code runs only in
/// Workers owned by an `<iframe sandbox="allow-scripts">` (opaque origin,
/// `connect-src 'none'`), never in the editor page.
///
/// Pass `sandboxURL` (a static sandbox.html with its own CSP) on sites with a
/// strict Content-Security-Policy: a `srcdoc` frame inherits the parent's
/// policy, a URL-loaded sandboxed frame does not. `sandboxDocument` (srcdoc)
/// suits pages without a CSP.
export function createPreviewSandbox({ sandboxDocument, sandboxURL, assetBaseURL, assetTexts, container = document.body, onLog = () => {}, startupTimeoutMilliseconds = 30000, blockedFrameMilliseconds = 4000 }) {
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.setAttribute("aria-hidden", "true");
  iframe.setAttribute("tabindex", "-1");
  iframe.setAttribute("title", "Widget runtime sandbox");
  iframe.style.cssText = "position:absolute;width:0;height:0;border:0;visibility:hidden";
  if (sandboxURL) iframe.src = sandboxURL;
  else iframe.srcdoc = sandboxDocument;

  const pending = new Map();
  let liveInterface = null, destroyed = false, interfacePaused = false;
  let sequence = 0;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const startupTimer = setTimeout(() => rejectReady(new Error("The preview runtime did not start")), startupTimeoutMilliseconds);
  ready.then(() => clearTimeout(startupTimer), () => clearTimeout(startupTimer));

  const loadText = async (name) => {
    const response = await fetch(new URL(name, assetBaseURL));
    if (!response.ok) throw new Error(`Unable to load ${name}`);
    return response.text();
  };
  const assets = assetTexts ? Promise.resolve(assetTexts) : Promise.all(["core.js", "util.js", "moment.min.js"].map(loadText))
    .then(([babel, util, moment]) => ({ babel, supportScripts: { "util.js": util, "moment.min.js": moment } }));

  // The frame says hello as soon as its script runs. A frame that loads but
  // never does was replaced by an error page: a content blocker or browser
  // policy blocked the sandbox document, which no retry will fix.
  let booted = false;
  const onMessage = (event) => {
    if (event.source !== iframe.contentWindow || event.origin !== "null") return;
    const message = event.data;
    if (!message || typeof message !== "object") return;
    booted = true;
    if (message.type === "booted") return;
    if (typeof message.type === "string" && message.type.startsWith("interface-") && liveInterface?.id === message.id) { liveInterface.receive(message); return; }
    if (message.type === "log") onLog(String(message.message));
    else if (message.type === "ready") resolveReady();
    else if (message.type === "failed") rejectReady(new Error(message.message));
    else if (message.type === "result" && pending.has(message.id)) {
      pending.get(message.id)(message.result);
      pending.delete(message.id);
    }
  };
  window.addEventListener("message", onMessage);

  iframe.addEventListener("load", async () => {
    setTimeout(() => {
      if (!booted) rejectReady(new Error("The browser blocked the preview sandbox. A content blocker or browser setting may be stopping it; allow this site or try another browser."));
    }, blockedFrameMilliseconds);
    try {
      const { babel } = await assets;
      iframe.contentWindow.postMessage({ type: "init", babel }, "*");
    } catch (error) { rejectReady(error); }
  }, { once: true });
  container.appendChild(iframe);

  return {
    ready,
    async execute({
      files,
      entry,
      manifest = null,
      environments = { "widget-size": "medium", "widget-param": "" },
      preview = { appearance: "light" },
      fixtures = {},
      prelude = "",
      actionID = null,
      timeoutMilliseconds = runtimeContract.executionTimeoutMilliseconds,
    }) {
      await ready;
      const { supportScripts } = await assets;
      const id = `run-${++sequence}`;
      const config = JSON.stringify({
        contract: runtimeContract, environments, preview, fixtures, actionID,
        manifest: manifest ?? null, hasManifest: manifest !== null && manifest !== undefined,
      });
      return new Promise((resolve) => {
        pending.set(id, resolve);
        // Messages to an opaque-origin frame cannot name a target origin.
        iframe.contentWindow.postMessage({
          type: "execute", id,
          job: { files, entry, prelude, config, supportScripts, timeoutMilliseconds },
        }, "*");
      });
    },
    async openInterface({files, route, onFrame, onError = () => {}, onNotice = () => {}, signal, rpc = {}}) {
      await ready;
      if(destroyed||signal?.aborted)throw new Error("Preview sandbox closed");
      if(typeof onFrame!=="function")throw new TypeError("onFrame is required");
      liveInterface?.close();
      const id = `ui-${++sequence}`;
      let closed=false, started=false, eventSequence=0, lastRPCSequence=0, timer;
      const events=new Map(), waiting=[], requests=new Map();
      const methods=Object.keys(rpc).filter(key=>typeof rpc[key]==="function"&&/^[a-z][A-Za-z0-9.]{0,63}$/.test(key)).slice(0,64);
      const granted=new Map(methods.map(key=>[key,rpc[key]]));
      let paused=interfacePaused, openingSent=false;
      let inFlight=null;
      let resolveStarted, rejectStarted;
      const startedPromise=new Promise((resolve,reject)=>{resolveStarted=resolve;rejectStarted=reject});
      const send=message=>iframe.contentWindow?.postMessage({...message,id},"*");
      function close(reason="Interface preview closed"){
        if(closed)return;
        closed=true;clearTimeout(timer);signal?.removeEventListener("abort",abort);
        if(openingSent)try{send({type:"interface-close"})}catch{}
        if(!started)rejectStarted(new Error(reason));
        for(const {resolve,timeout} of events.values()){clearTimeout(timeout);resolve(false)}
        events.clear();waiting.length=0;inFlight=null;cancelRequests();if(liveInterface?.id===id)liveInterface=null;
      }
      function cancelRequests(){for(const request of requests.values()){clearTimeout(request.timeout);request.controller.abort()}requests.clear()}
      async function receiveRPC(message){
        const rpcID=message.rpcID, fn=granted.get(message.method);
        if(typeof rpcID!=="string"||!/^rpc-[1-9]\d{0,15}$/.test(rpcID))return;
        const sequence=Number(rpcID.slice(4));
        // IDs are strictly increasing within the isolated Worker session.
        // A replay after completion must never re-execute a native mutation.
        if(!Number.isSafeInteger(sequence)||sequence<=lastRPCSequence)return;
        lastRPCSequence=sequence;
        const reject=error=>send({type:"interface-rpc-result",rpcID,ok:false,error});
        if(closed||paused||!fn||requests.size>=16){reject("[interface:bridge_denied]");return}
        const controller=new AbortController();
        const request={controller,timeout:setTimeout(()=>{
          if(requests.delete(rpcID)){controller.abort();reject("[interface:bridge_timeout]")}
        },4500)};
        requests.set(rpcID,request);
        try{
          const args=copyJSON(message.args??null);
          const value=await fn(args,{signal:controller.signal});
          if(closed||paused||requests.get(rpcID)!==request)return;
          send({type:"interface-rpc-result",rpcID,ok:true,value:copyJSON(value??null)});
        }catch(error){if(!closed&&!paused&&requests.get(rpcID)===request)reject(String(error?.message??"[interface:bridge_error]").slice(0,512))}
        finally{clearTimeout(request.timeout);if(requests.get(rpcID)===request)requests.delete(rpcID)}
      }
      const abort=()=>close("Interface preview cancelled");
      function fail(reason){if(!closed){close(reason);onError(reason)}}
      function armStartup(){
        clearTimeout(timer);
        if(!closed&&!started&&!paused)timer=setTimeout(()=>fail("Interface preview did not start."),40000);
      }
      function begin(){
        if(closed||paused||openingSent)return;
        openingSent=true;armStartup();
        try{send({type:"interface-open",files,route,methods})}catch{fail("Interface preview could not be sent.")}
      }
      function pump(){
        if(closed||!started||paused||inFlight!==null||!waiting.length)return;
        const eventID=waiting.shift(),item=events.get(eventID);
        if(!item)return pump();
        inFlight=eventID;
        item.timeout=setTimeout(()=>fail("Interface action did not finish."),6500);
        try{send({type:"interface-event",eventID,event:item.event})}catch{fail("Interface event could not be sent.")}
      }
      const handle={
        id,close,
        receive(message){
          if(closed)return;
          if(message.type==="interface-rpc"){void receiveRPC(message)}
          else if(message.type==="interface-frame"){
            try{onFrame(message.frame)}catch{fail("Interface renderer rejected a frame.")}
          }else if(message.type==="interface-ready"&&!started){
            started=true;clearTimeout(timer);resolveStarted(handle);
          }else if(message.type==="interface-event-result"){
            const item=events.get(message.eventID);
            if(item&&message.eventID===inFlight){
              clearTimeout(item.timeout);events.delete(message.eventID);inFlight=null;item.resolve(!item.cancelled&&message.accepted===true);pump();
            }
          }else if(message.type==="interface-error"||message.type==="interface-closed")fail(String(message.message||"Interface preview closed"));
        },
        pause(){if(!closed&&!paused){
          paused=true;
          // Drop unsent actions at the lifecycle boundary. Keep the one
          // in-flight event until its result so the worker remains serialized.
          for(const eventID of waiting.splice(0)){const item=events.get(eventID);events.delete(eventID);item?.resolve(false)}
          const running=events.get(inFlight);
          if(running){running.cancelled=true;clearTimeout(running.timeout)}
          clearTimeout(timer);cancelRequests();
          if(openingSent)send({type:"interface-pause"})
        }},
        resume(){if(!closed&&paused){
          paused=false;
          if(openingSent){send({type:"interface-resume"});armStartup()}else begin();
          const running=events.get(inFlight);
          if(running)running.timeout=setTimeout(()=>fail("Interface action did not finish."),6500);
          pump()
        }},
        dispatch(event){
          if(closed||!started||paused)return Promise.resolve(false);
          // Coalesce only adjacent unsent inputs for the same mounted
          // handler. Never reorder across submit/change/click or another field.
          const last=waiting.at(-1),item=events.get(last);
          if(event.kind==="onInput"&&item?.event.kind==="onInput"&&item.event.id===event.id){
            events.delete(last);waiting.pop();item.resolve(false);
          }
          if(events.size>=64){onNotice("Interface input queue is full; retry the action.");return Promise.resolve(false)}
          const eventID=`event-${++eventSequence}`;
          return new Promise(resolve=>{
            events.set(eventID,{resolve,timeout:null,event});
            waiting.push(eventID);pump();
          });
        }
      };
      liveInterface=handle;
      signal?.addEventListener("abort",abort,{once:true});
      if(signal?.aborted){abort();return startedPromise}
      begin();
      return startedPromise;
    },
    pauseInterface(){interfacePaused=true;liveInterface?.pause()},
    resumeInterface(){interfacePaused=false;liveInterface?.resume()},
    destroy() {
      destroyed=true;
      clearTimeout(startupTimer);rejectReady(new Error("Preview sandbox closed"));
      liveInterface?.close();
      window.removeEventListener("message", onMessage);
      iframe.remove();
      for (const resolve of pending.values()) resolve({ tree: null, error: { kind: "internalError", message: "Preview sandbox closed" }, logs: [], diagnostics: [] });
      pending.clear();
    },
  };
}
