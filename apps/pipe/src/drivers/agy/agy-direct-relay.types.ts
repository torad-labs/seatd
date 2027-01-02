import type { SdkMcpManifest } from "../../acp/acp.types.ts";
import type { AgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
import type { Command, Observe } from "../../stream/operation.types.ts";
import type { ToolLookup } from "../../stream/tool-lookup.types.ts";

type ToolScope = NonNullable<Extract<Command, { kind: "open" }>["tools"]>;
type Answer = Extract<Command, { kind: "hostReply" | "decision" | "cancel" }>;
/** What is settled of Desktop's tools when the relay opens. */
interface RelayRules {
  readonly lookup?: ToolLookup | undefined;
}
interface ToolRelay {
  folder: AgyRegistration | undefined;
  manifests: ReadonlyMap<string, SdkMcpManifest> | undefined;
  names: readonly string[];
  request(
    ...exchange: [
      id: string,
      signal: AbortSignal | undefined,
      observe: Observe,
      callback: { send(): void; matches(reply: Answer): boolean },
    ]
  ): Promise<Answer | undefined>;
}

export type { Answer, RelayRules, ToolRelay, ToolScope };
