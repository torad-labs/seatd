import type { JsonValue } from "./json-value.types.ts";

type ActionKey = Readonly<Record<"sender" | "id", string>>;
type TargetEntity = Readonly<{
  readonly kind: "turn" | "prompt" | "task" | "config" | "session";
  readonly id: string;
  readonly expectedState?: string;
}>;
type PipeAction = ActionKey & {
  readonly source: string;
  readonly expectedChild?: number;
  readonly expectedGeneration?: number;
  readonly workId?: string;
  readonly targetEntity?: TargetEntity;
  readonly class: "ordinary" | "control";
  readonly kind: string;
  readonly payload: JsonValue;
};
type ActionReason =
  | "id_conflict"
  | "stale_generation"
  | "stale_child"
  | "stale_target"
  | "forbidden"
  | "cancelled"
  | "retired"
  | "unconfirmed"
  | "driver_refused"
  | "invalid"
  | "blocked";
type ConfigFailure =
  | { readonly kind: "refused" | "launchFailed"; readonly words: string }
  | { readonly kind: "closedBeforeAnswer" };
type ActionOutcome = "accepted" | "entered" | "applied" | "refused" | "uncertain";
type DrainReport = Readonly<Record<"transport" | "settlement" | "handover", boolean>> & {
  /**
   * Whether a turn is open. Absent when the pipe cannot tell: its adapter follows no turns, or something it was given
   * has not settled, so a turn may be about to open. A pipe from before this field never says.
   */
  readonly isTurnOpen?: boolean;
};
interface ActionReceipt extends ActionKey {
  readonly generation: number;
  readonly seq: number;
  readonly outcome: ActionOutcome;
  readonly reason?: ActionReason;
  readonly detail?: string;
  readonly failure?: ConfigFailure;
  readonly drain?: DrainReport;
  readonly cancellation?: {
    readonly workId: string;
    readonly abandoned: number;
    readonly disposition: "abandoned" | "retire";
  };
}
type ActionRequest =
  | { readonly token: string; readonly action: PipeAction }
  | { readonly token: string; readonly lookup: ActionKey };

export type {
  ActionKey,
  ActionReason,
  ActionReceipt,
  ActionRequest,
  ConfigFailure,
  DrainReport,
  PipeAction,
  TargetEntity,
};
