import type { SdkMcpManifest } from "../../acp/acp.types.ts";
import type { AgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { ListedPage } from "../../acp/acp-sdk-bridge.types.ts";
import type { Command, Observe } from "../../stream/operation.types.ts";
import type { ToolLookup } from "../../stream/tool-lookup.types.ts";

type Answer = Extract<Command, { kind: "hostReply" | "decision" | "cancel" }>;
/** What is settled of Desktop's tools when the relay opens. */
interface RelayRules {
  readonly lookup?: ToolLookup | undefined;
}
interface ToolRelay {
  folder: AgyRegistration | undefined;
  /** What Desktop said of a server ahead of time. */
  manifestOf(server: string): SdkMcpManifest | undefined;
  /** Whether Desktop serves it now, and it is not turned off. */
  serves(server: string): boolean;
  /** AGY was told this of a server it came for. */
  introduced(server: string, result: JsonRecord): void;
  listed(server: string, listing: ListedPage): void;
  /** AGY has come for a server, whatever came of it. */
  came(server: string): void;
  request(
    ...exchange: [
      id: string,
      signal: AbortSignal | undefined,
      observe: Observe,
      callback: { send(): void; matches(reply: Answer): boolean },
    ]
  ): Promise<Answer | undefined>;
}

export type { Answer, RelayRules, ToolRelay };
