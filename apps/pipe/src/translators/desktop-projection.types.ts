import type { FrameContext } from "../acp/acp-frames.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Observation } from "../stream/operation.types.ts";
import type { ToolLookup } from "../stream/tool-lookup.types.ts";

type DesktopContext = FrameContext & { readonly contractVersion?: string; readonly lookup?: ToolLookup };
interface DesktopOutput {
  /** The window of Desktop that shows this chat, while one is attached. What goes into its input box is sent there. */
  readonly window: string | undefined;
  readonly context: DesktopContext;
  send(line: string): void;
  write(frame: JsonRecord): void;
  lifecycle(id: string, state: "started" | "cancelled"): void;
  system(subtype: string, details: JsonRecord): void;
  ask(event: Extract<Observation, { kind: "ask" }>): void;
  hook(event: Extract<Observation, { kind: "withdrawn" | "opportunity" | "stopHook" }>): void;
  disconnect(id: string): void;
}

export type { DesktopContext, DesktopOutput };
