import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { sandbox } from "@/runtime.ts";
import { executionFiles, type Project } from "@/project.ts";
import { createInterfaceRenderer } from "../../../preview-engine/src/interface/renderer.js";
import type { InterfacePreviewHandle } from "../../../preview-engine/src/browser/client.js";

/// This preview deliberately does not grant device APIs. WebView content is
/// not enabled until the dedicated child sandbox/resource policy is in place.
export function InterfacePreview({project}: {project: Project}) {
  const root=useRef<HTMLDivElement>(null);
  const [attempt,setAttempt]=useState(0);
  const [status,setStatus]=useState<"starting"|"ready"|"failed">("starting");
  const [problem,setProblem]=useState("");
  const files=project.files;
  useEffect(()=>{
    const element=root.current;
    if(!element)return;
    const controller=new AbortController();
    let handle:InterfacePreviewHandle|undefined;
    let renderer:ReturnType<typeof createInterfaceRenderer>|undefined;
    let stopped=false;
    const fail=(message:string)=>{
      if(stopped)return;
      renderer?.close();handle?.close();
      setProblem(message);setStatus("failed");
    };
    setStatus("starting");setProblem("");
    const timer=setTimeout(()=>{
      renderer=createInterfaceRenderer({
        root:element,
        dispatch:event=>handle?.dispatch(event)??false,
        onError: error=>fail(error instanceof Error?error.message:String(error)),
      });
      void sandbox.openInterface({
        files:executionFiles(files),route:{path:"/",params:{}},
        signal:controller.signal,
        onFrame:frame=>{if(!stopped)renderer?.render(frame)},
        onError:fail,
      }).then(value=>{
        if(stopped){value.close();return}
        handle=value;setStatus("ready");
      },error=>{if(!stopped)fail(error instanceof Error?error.message:String(error))});
    },250);
    return()=>{
      stopped=true;clearTimeout(timer);controller.abort();handle?.close();renderer?.close();
    };
  },[files,attempt]);
  return <section className="flex min-h-80 flex-col border-b bg-stage p-3 gap-2" aria-label="Interface preview">
    <div className="flex items-center justify-between gap-2">
      <strong className="text-sm">Interface preview</strong>
      <Button size="sm" variant="outline" onClick={()=>setAttempt(n=>n+1)}>Restart</Button>
    </div>
    <p className="text-xs text-muted-foreground">Interactive JSX preview. Device APIs and embedded WebView content are not available in this experimental preview.</p>
    {status==="starting"&&<p role="status" className="text-xs">Starting interface…</p>}
    {status==="failed"&&<p role="alert" className="text-sm text-destructive">{problem}</p>}
    <div ref={root} inert={status!=="ready"} className="min-h-72 flex flex-col overflow-auto rounded-lg border bg-card p-2" />
  </section>;
}
