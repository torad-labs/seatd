import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { ActionReceipt, PipeAction, TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { ActionLedger } from "./action-ledger.port.ts";
import type { DrainState } from "./drain-barriers.machine.ts";
import type { CurrentEntity } from "./pipe-capability.policy.ts";

interface ActionDriver {
  // Read from the same live driver right before dispatch. The driver takes
  // ownership of the entire frame synchronously, before awaiting its result.
  entity(target: TargetEntity): CurrentEntity | undefined;
  activity(): DrainState;
  /** Whether what comes after this action waits until the program is known to have taken it. */
  holdsLane?(action: PipeAction): boolean;
  /** Whether the program is known to have asked this prompt, open or over, and to have asked for nothing secret in it. */
  asksNoSecret?(prompt: string): boolean;
  actuate(action: PipeAction): Promise<{
    outcome: "applied" | "entered" | "refused" | "uncertain";
    detail?: string;
    failure?: NonNullable<ActionReceipt["failure"]>;
  }>;
}
/** `busy`: a line at the boundary cannot wait behind the action that holds the lane, so its sender offers it again. */
type ActionReply =
  | ActionReceipt
  | { readonly error: "busy" | "forbidden" | "invalid" | "missing" | "unavailable" };
interface DaemonBridge {
  pipeInput(request: JsonValue): ActionReply;
  /** The caller already owns the relay. Do not enqueue behind another writer. */
  atBoundary(request: JsonValue): ActionReply;
  pipeControl(request: JsonValue): ActionReply;
}

interface ActionPorts {
  readonly journal: ActionLedger;
  readonly driver: ActionDriver;
  /** A scoped receiver checks the current assignment both when enqueuing and before writing. */
  hasWork?(action: PipeAction): boolean;
  canPublish?(action: PipeAction, generation: number): boolean;
  publish(receipt: ActionReceipt, admitted?: PipeAction): void;
  fault(cause: unknown): void;
}

export type { ActionDriver, ActionPorts, ActionReply, DaemonBridge };
