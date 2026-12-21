import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { ActionReceipt, PipeAction, TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { DrainState } from "./drain-barriers.machine.ts";
import type { CurrentEntity } from "./pipe-capability.policy.ts";

interface ActionDriver {
  // Read from the same live driver right before dispatch. The driver takes
  // ownership of the entire frame synchronously, before awaiting its result.
  entity(target: TargetEntity): CurrentEntity | undefined;
  activity(): DrainState;
  actuate(
    action: PipeAction,
  ): Promise<{
    outcome: "applied" | "entered" | "refused" | "uncertain";
    detail?: string;
    failure?: NonNullable<ActionReceipt["failure"]>;
  }>;
}
type ActionReply = ActionReceipt | { readonly error: "forbidden" | "invalid" | "missing" | "unavailable" };
interface DaemonBridge {
  pipeInput(request: JsonValue): ActionReply;
  pipeControl(request: JsonValue): ActionReply;
}

export type { ActionDriver, ActionReply, DaemonBridge };
