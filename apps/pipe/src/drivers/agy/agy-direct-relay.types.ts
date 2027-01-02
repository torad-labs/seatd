import type { AgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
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
  serves(server: string): boolean;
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
