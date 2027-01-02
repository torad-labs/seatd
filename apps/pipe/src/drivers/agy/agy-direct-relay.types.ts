import type { SdkMcpManifest } from "../../acp/acp.types.ts";
import type { AgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { CallApproval } from "../../acp/acp-sdk-bridge.types.ts";
import type { Command, Observe } from "../../stream/operation.types.ts";

type ToolScope = NonNullable<Extract<Command, { kind: "open" }>["tools"]>;
type Answer = Extract<Command, { kind: "hostReply" | "decision" | "cancel" }>;
interface ToolRelay {
  folder: AgyRegistration | undefined;
  readonly bundles: Array<{
    source: AgyRegistration;
    release(): void;
    keys: Map<string, string>;
    prefix: string;
  }>;
  readonly opening: Set<string>;
  opened: (() => void) | undefined;
  readonly lazy: Set<string>;
  manifests: ReadonlyMap<string, SdkMcpManifest> | undefined;
  names: readonly string[];
  approve(
    ...invocation: [server: string, message: JsonRecord, signal: AbortSignal, observe: Observe]
  ): Promise<CallApproval>;
  request(
    ...exchange: [
      id: string,
      signal: AbortSignal | undefined,
      observe: Observe,
      callback: { send(): void; matches(reply: Answer): boolean },
    ]
  ): Promise<Answer | undefined>;
}

export type { Answer, ToolRelay, ToolScope };
