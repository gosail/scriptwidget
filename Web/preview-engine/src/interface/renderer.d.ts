import type { InterfaceFrame } from "../browser/client.js";
export interface InterfaceRenderer {
  render(frame: InterfaceFrame): boolean;
  close(): void;
}
export function createInterfaceRenderer(options: {
  root: HTMLElement;
  document?: Document;
  dispatch(event: { revision: number; id: string; kind: string; value?: unknown; inputSequence?: number }): Promise<boolean> | boolean;
  onError?(error: unknown): void;
}): InterfaceRenderer;
