// Inline script of the sandboxed preview frame (opaque origin, no network).
// It accepts messages only from its parent, owns the compiler Worker, starts
// one executor Worker per run, and enforces the execution deadline.
export function sandboxFrame(compilerWorkerSource, executorWorkerSource, interfaceWorkerSource) {
  "use strict";
  const maximumResultBytes = 4 * 1024 * 1024;
  let parentOrigin = null;
  let compiler = null;
  let compilerReady = null;
  const pending = new Map();
  const executorURL = URL.createObjectURL(new Blob([executorWorkerSource], { type: "text/javascript" }));

  const reply = (message) => window.parent.postMessage(message, parentOrigin);
  // Startup progress and uncaught errors, before the parent origin is known.
  const report = (text) => window.parent.postMessage({ type: "log", message: String(text).slice(0, 500) }, "*");
  // Lets the parent tell a running sandbox from a blocked one.
  window.parent.postMessage({ type: "booted" }, "*");
  window.addEventListener("error", (event) => report(`frame error: ${event.message}`));
  window.addEventListener("unhandledrejection", (event) => report(`frame rejection: ${event.reason?.message ?? event.reason}`));
  const errorResult = (kind, message) => JSON.stringify({ tree: null, error: { kind, message }, logs: [], diagnostics: [] });

  function startCompiler(babel) {
    const url = URL.createObjectURL(new Blob([compilerWorkerSource], { type: "text/javascript" }));
    // Keep the blob URL alive: WebKit fetches Worker scripts asynchronously
    // and fails to start the Worker if the URL is revoked right away.
    compiler = new Worker(url);
    report("compiler worker created");
    compilerReady = new Promise((resolve, reject) => {
      compiler.onmessage = (event) => {
        const message = event.data;
        if (message?.type === "ready") { resolve(); return; }
        if (message?.type === "prepared" && pending.has(message.id)) {
          pending.get(message.id)(message.prepared);
          pending.delete(message.id);
        }
      };
      compiler.onerror = (event) => { report(`compiler error: ${event.message}`); reject(new Error(event.message || "Compiler failed to start")); };
    });
    compiler.postMessage({ type: "init", babel });
  }

  function prepare(id, job) {
    return new Promise((resolve) => {
      pending.set(id, resolve);
      compiler.postMessage({ type: "prepare", id, files: job.files, entry: job.entry, prelude: job.prelude, manifest: JSON.parse(job.config).manifest ?? null, actionID: JSON.parse(job.config).actionID ?? null });
    });
  }

  function execute(job, prepared) {
    return new Promise((resolve) => {
      const worker = new Worker(executorURL);
      let settled = false;
      const settle = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        worker.terminate();
        resolve(value);
      };
      const deadline = setTimeout(() => settle(errorResult("resourceLimit", "Script exceeded the 5-second execution limit")), job.timeoutMilliseconds + 50);
      worker.onmessage = (event) => settle(typeof event.data === "string" && event.data.length <= maximumResultBytes
        ? event.data : errorResult("internalError", "Invalid execution result"));
      worker.onerror = (event) => { event.preventDefault(); settle(errorResult("internalError", event.message || "Execution worker failed")); };
      const config = JSON.parse(job.config);
      worker.postMessage({
        config: JSON.stringify({ ...config, environments: { ...prepared.timelineEnvironment, ...config.environments, ...(prepared.actionID ? { "widget-size": "action", "action-id": prepared.actionID, "action-source": "web-preview" } : {}) }, actionID: prepared.actionID, liveActivityPresentation: ["live-activity", "dynamic-island"].includes(config.environments?.["widget-size"]), manifest: prepared.manifest, hasManifest: prepared.hasManifest }),
        code: prepared.code,
        imports: prepared.imports,
        files: prepared.files,
        supportScripts: job.supportScripts,
        timeoutMilliseconds: job.timeoutMilliseconds,
      });
    });
  }

  function validResult(text) {
    try {
      const value = JSON.parse(text);
      const ok = value && typeof value === "object" && (value.tree === null || typeof value.tree === "string") &&
        (value.error === null || (typeof value.error === "object" && typeof value.error.kind === "string")) &&
        Array.isArray(value.logs) && Array.isArray(value.diagnostics);
      return ok ? value : null;
    } catch { return null; }
  }


  // A single preview session, separate from the disposable Widget executor.
  let live = null;
  function closeInterface(reason, error = false) {
    if (!live) return;
    const current = live; live = null;
    clearTimeout(current.deadline); clearInterval(current.heartbeat);
    current.rpc.clear();
    const waiting=pending.get(current.compileID);
    pending.delete(current.compileID);
    waiting?.({ok:false});
    const finish=()=>{
      current.worker?.terminate();
      if(current.url){URL.revokeObjectURL(current.url);current.url=null}
    };
    // Normal user close gives the script a short bounded cleanup opportunity.
    // Timeout/error exits remain immediate; never let a stuck worker block exit.
    if(!error&&current.worker&&current.ready){
      const deadline=setTimeout(finish,350);
      current.worker.onmessage=event=>{
        try{if(JSON.parse(event.data)?.type==="closed"){clearTimeout(deadline);finish()}}catch{}
      };
      try{current.worker.postMessage({type:"close"})}catch{clearTimeout(deadline);finish()}
    }else finish();
    reply({type:error?"interface-error":"interface-closed",id:current.id,message:reason});
  }
  function armInterface(current, reason, ms=5050) {
    clearTimeout(current.deadline);
    current.deadlineReason=reason;current.deadlineMilliseconds=ms;
    if(!current.paused)current.deadline=setTimeout(()=>{if(live===current&&!current.paused)closeInterface(reason,true)},ms);
  }
  async function openInterface(message) {
    if(!interfaceWorkerSource||!message.files||typeof message.files!=="object"){
      reply({type:"interface-error",id:message.id,message:"Interface preview unavailable."});return;
    }
    closeInterface("Replaced");
    const current={id:message.id,compileID:"interface:"+message.id,worker:null,url:null,
      deadline:null,deadlineReason:null,deadlineMilliseconds:0,heartbeat:null,lastPong:performance.now(),ready:false,paused:false,eventID:null,
      methods:new Set(Array.isArray(message.methods)?message.methods.filter(x=>typeof x==="string"&&/^[a-z][A-Za-z0-9.]{0,63}$/.test(x)).slice(0,64):[]),rpc:new Set()};
    live=current;
    armInterface(current,"Interface compilation timed out.",30000);
    try{
      await compilerReady;
      if(live!==current)return;
      const prepared=await new Promise(resolve=>{
        pending.set(current.compileID,resolve);
        compiler.postMessage({type:"prepareInterface",id:current.compileID,files:message.files});
      });
      if(live!==current)return;
      if(!prepared?.ok){closeInterface(String(prepared?.error?.message||"Invalid interface.").slice(0,512),true);return}
      current.url=URL.createObjectURL(new Blob([interfaceWorkerSource],{type:"text/javascript"}));
      current.worker=new Worker(current.url);
      armInterface(current,"Interface startup timed out.");
      current.worker.onerror=event=>{event.preventDefault();if(live===current)closeInterface("Interface worker failed.",true)};
      current.worker.onmessage=event=>{
        if(live!==current)return;
        let value;
        try{
          if(typeof event.data!=="string"||event.data.length>600*1024)throw Error();
          value=JSON.parse(event.data);
        }catch{closeInterface("Invalid interface result.",true);return}
        if(!value||typeof value!=="object")return;
        if(value.type==="frame"){
          if(!Number.isSafeInteger(value.frame?.revision)||value.frame.revision<1){closeInterface("Invalid interface frame.",true);return}
          reply({type:"interface-frame",id:current.id,frame:value.frame});
        }else if(value.type==="ready"&&!current.ready){
          current.ready=true;clearTimeout(current.deadline);current.deadlineReason=null;current.lastPong=performance.now();
          reply({type:"interface-ready",id:current.id});
          current.heartbeat=setInterval(()=>{
            if(live!==current||current.paused)return;
            if(performance.now()-current.lastPong>10000){closeInterface("Interface stopped responding.",true);return}
            current.worker.postMessage({type:"ping"});
          },3000);
        }else if(value.type==="pong")current.lastPong=performance.now();
        else if(value.type==="event-result"&&current.eventID!==null&&value.id===current.eventID){
          current.eventID=null;clearTimeout(current.deadline);current.deadlineReason=null;
          reply({type:"interface-event-result",id:current.id,eventID:value.id,accepted:value.accepted===true});
        }else if(value.type==="rpc"){
          const id=value.id;
          if(typeof id!=="string"||!/^rpc-\d+$/.test(id)||current.rpc.has(id))return;
          if(current.paused||!current.methods.has(value.method)||current.rpc.size>=16){
            current.worker.postMessage({type:"rpc-result",id,ok:false,error:"[interface:bridge_denied]"});return;
          }
          current.rpc.add(id);
          reply({type:"interface-rpc",id:current.id,rpcID:id,method:value.method,args:value.args});
        }else if(value.type==="error")closeInterface(String(value.message??"Interface execution failed.").slice(0,512),true);
      };
      if(current.paused)current.worker.postMessage({type:"pause"});
      current.worker.postMessage({type:"start",prepared:{ok:true,code:prepared.code,interface:prepared.interface,imports:prepared.imports,fileSnapshot:prepared.fileSnapshot},route:message.route,methods:[...current.methods]});
    }catch{if(live===current)closeInterface("Interface preview failed.",true)}
  }
  function handleInterface(message) {
    if(message.type==="interface-open"){void openInterface(message);return true}
    if(!["interface-event","interface-close","interface-rpc-result","interface-pause","interface-resume"].includes(message.type))return false;
    if(!live||live.id!==message.id)return true;
    if(message.type==="interface-close"){closeInterface("Closed");return true}
    const current=live;
    if(message.type==="interface-rpc-result"){
      if(current.rpc.delete(message.rpcID))current.worker?.postMessage({type:"rpc-result",id:message.rpcID,ok:message.ok,value:message.value,error:message.error});
      return true;
    }
    if(message.type==="interface-pause"||message.type==="interface-resume"){
      if(message.type==="interface-pause"&&!current.paused){
        current.paused=true;clearTimeout(current.deadline);current.rpc.clear();current.worker?.postMessage({type:"pause"})
      }else if(message.type==="interface-resume"&&current.paused){
        current.paused=false;current.lastPong=performance.now();
        current.worker?.postMessage({type:"resume"});
        if(current.deadlineReason)armInterface(current,current.deadlineReason,current.deadlineMilliseconds);
      }
      return true;
    }
    let bytes;
    try{bytes=JSON.stringify(message.event).length}catch{bytes=Infinity}
    if(!current.ready||current.paused||current.eventID!==null||typeof message.eventID!=="string"||bytes>64*1024){
      reply({type:"interface-event-result",id:message.id,eventID:message.eventID,accepted:false});return true;
    }
    current.eventID=message.eventID;
    armInterface(current,"Interface action timed out.");
    current.worker.postMessage({type:"event",id:message.eventID,event:message.event});
    return true;
  }

  report("frame ready");
  window.addEventListener("message", async (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || typeof message !== "object" || typeof message.type !== "string") return;
    if (message.type === "init" && parentOrigin === null && typeof message.babel === "string") {
      parentOrigin = event.origin === "null" ? "*" : event.origin;
      try {
        startCompiler(message.babel);
        await compilerReady;
        reply({ type: "ready" });
      } catch (error) {
        reply({ type: "failed", message: `${error?.name ?? "Error"}: ${error?.message ?? error}` });
      }
      return;
    }
    if (parentOrigin !== null && (parentOrigin === "*" || event.origin === parentOrigin) && typeof message.id === "string" && handleInterface(message)) return;
    if (message.type !== "execute" || parentOrigin === null || typeof message.id !== "string") return;
    const job = message.job;
    if (!job || typeof job !== "object" || typeof job.config !== "string" || !job.files || typeof job.files !== "object") return;
    await compilerReady;
    const started = performance.now();
    const prepared = await prepare(message.id, job);
    const compiledAt = performance.now();
    const resultText = prepared.ok ? await execute(job, prepared) : JSON.stringify({ tree: null, error: prepared.error, logs: [], diagnostics: [] });
    const result = validResult(resultText) ?? validResult(errorResult("internalError", "Invalid execution result"));
    result.timing = { compileMilliseconds: compiledAt - started, executeMilliseconds: performance.now() - compiledAt };
    reply({ type: "result", id: message.id, result });
  });
}
