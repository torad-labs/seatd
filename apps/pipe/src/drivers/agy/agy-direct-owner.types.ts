import type { Command, Dispatch } from "../../stream/operation.types.ts";
import type { ChildWire } from "./agy-direct-child.adapter.ts";
import type { DirectHooks } from "./agy-direct-hooks.service.ts";
import type { DirectOutput } from "./agy-direct-output.adapter.ts";
import type { DirectTools } from "./agy-direct-tools.adapter.ts";

interface DirectOwner extends DirectOutput {
  readonly tools: DirectTools;
  readonly childWire: ChildWire;
  open(command: Extract<Command, { kind: "open" }>, routes: DirectHooks): Dispatch;
  reviewPending: { id: string; isWithdrawn: boolean } | undefined;
  sending: Promise<void> | undefined;
  disconnect(): void;
}

export type { DirectOwner };
