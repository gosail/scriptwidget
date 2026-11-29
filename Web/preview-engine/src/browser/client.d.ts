import type { Appearance, ExecutionResult, WidgetManifest, PackageFiles } from "../types.js";

export interface ExecuteJob {
  files: PackageFiles;
  entry?: string;
  manifest?: WidgetManifest | null;
  environments?: Record<string, string>;
  preview?: { appearance: Appearance };
  fixtures?: unknown;
  prelude?: string;
  /// Run a declared action against preview data only.
  actionID?: string | null;
  timeoutMilliseconds?: number;
}

export interface InterfaceFrame { revision: number; tree: unknown; inputAck?: { id: string; sequence: number } }
export interface InterfacePreviewHandle {
  dispatch(event: { revision: number; id: string; kind: string; value?: unknown; inputSequence?: number }): Promise<boolean>;
  pause(): void;
  resume(): void;
  close(): void;
}
export interface PreviewSandbox {
  ready: Promise<void>;
  execute(job: ExecuteJob): Promise<ExecutionResult>;
  openInterface(options: {
    files: PackageFiles;
    route?: { path?: string; params?: Record<string, string | number | boolean | null> };
    onFrame(frame: InterfaceFrame): void;
    onError?(message: string): void;
    onNotice?(message: string): void;
    signal?: AbortSignal;
    rpc?: Record<string, (args: unknown, context: { signal: AbortSignal }) => unknown | Promise<unknown>>;
  }): Promise<InterfacePreviewHandle>;
  /** Pause or resume even while openInterface is waiting for startup. */
  pauseInterface(): void;
  resumeInterface(): void;
  destroy(): void;
}

export function createPreviewSandbox(options: {
  sandboxDocument?: string;
  sandboxURL?: string;
  assetBaseURL?: URL | string;
  assetTexts?: { babel: string; supportScripts: Record<string,string> };
  container?: HTMLElement;
  onLog?: (level: string, message: string) => void;
  startupTimeoutMilliseconds?: number;
  /// How long a loaded frame may stay silent before it counts as blocked.
  blockedFrameMilliseconds?: number;
}): PreviewSandbox;
