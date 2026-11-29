import { runtimeContract } from "../contract.js";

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
  let liveInterface = null, destroyed = false;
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
    async openInterface({files, route, onFrame, onError = () => {}, onNotice = () => {}, signal}) {
      await ready;
      if(destroyed||signal?.aborted)throw new Error("Preview sandbox closed");
      if(typeof onFrame!=="function")throw new TypeError("onFrame is required");
      liveInterface?.close();
      const id = `ui-${++sequence}`;
      let closed=false, started=false, eventSequence=0, timer;
      const events=new Map(), waiting=[];
      let inFlight=null;
      let resolveStarted, rejectStarted;
      const startedPromise=new Promise((resolve,reject)=>{resolveStarted=resolve;rejectStarted=reject});
      const send=message=>iframe.contentWindow?.postMessage({...message,id},"*");
      function close(reason="Interface preview closed"){
        if(closed)return;
        closed=true;clearTimeout(timer);signal?.removeEventListener("abort",abort);
        try{send({type:"interface-close"})}catch{}
        if(!started)rejectStarted(new Error(reason));
        for(const {resolve,timeout} of events.values()){clearTimeout(timeout);resolve(false)}
        events.clear();waiting.length=0;inFlight=null;if(liveInterface?.id===id)liveInterface=null;
      }
      const abort=()=>close("Interface preview cancelled");
      function fail(reason){if(!closed){close(reason);onError(reason)}}
      function pump(){
        if(closed||!started||inFlight!==null||!waiting.length)return;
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
          if(message.type==="interface-frame"){
            try{onFrame(message.frame)}catch{fail("Interface renderer rejected a frame.")}
          }else if(message.type==="interface-ready"&&!started){
            started=true;clearTimeout(timer);resolveStarted(handle);
          }else if(message.type==="interface-event-result"){
            const item=events.get(message.eventID);
            if(item&&message.eventID===inFlight){
              clearTimeout(item.timeout);events.delete(message.eventID);inFlight=null;item.resolve(message.accepted===true);pump();
            }
          }else if(message.type==="interface-error"||message.type==="interface-closed")fail(String(message.message||"Interface preview closed"));
        },
        dispatch(event){
          if(closed||!started)return Promise.resolve(false);
          if(events.size>=64){
            const last=waiting.at(-1),item=events.get(last);
            if(event.kind==="onInput"&&item?.event.kind==="onInput"&&item.event.id===event.id){
              events.delete(last);waiting.pop();item.resolve(false);
            }else{onNotice("Interface input queue is full; retry the action.");return Promise.resolve(false)}
          }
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
      timer=setTimeout(()=>fail("Interface preview did not start."),40000);
      try{send({type:"interface-open",files,route})}catch{fail("Interface preview could not be sent.")}
      return startedPromise;
    },
    destroy() {
      destroyed=true;
      liveInterface?.close();
      window.removeEventListener("message", onMessage);
      iframe.remove();
      for (const resolve of pending.values()) resolve({ tree: null, error: { kind: "internalError", message: "Preview sandbox closed" }, logs: [], diagnostics: [] });
      pending.clear();
    },
  };
}
