import type { JsonRecord } from "../acp/acp.types.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { TurnOutcome } from "./codex.types.ts";

/*
 * What Desktop is told when a Codex turn ends, for each status Codex can give a turn. The statuses are codex-cli
 * 0.170.0's `TurnStatus` (`codex app-server generate-ts`, v2/TurnStatus.ts): `completed`, `interrupted`, `failed` and
 * `inProgress`. The rows must name every one (`namingEvery`), and a status outside them has its own answer, which is
 * never a success. `isSuccess` is whether the turn did what it was given; a silent handoff counts as delivered only then.
 */

const TURN_STATUSES = ["completed", "interrupted", "failed", "inProgress"] as const;
type CodexTurnStatus = (typeof TURN_STATUSES)[number];

interface TurnEnd {
  readonly isSuccess: boolean;
  readonly stopReason: "end_turn" | "cancelled";
  /** What Desktop's result says went wrong; a result with one is an error. */
  readonly error: string | undefined;
}

type EndOf = (reason: string | undefined) => TurnEnd;

function withReason(what: string, reason: string | undefined): string {
  if (reason === undefined) {
    return what;
  }
  return `${what}: ${reason}`;
}

const END_OF = readerOf<CodexTurnStatus, EndOf>(
  namingEvery<CodexTurnStatus, EndOf>()([
    // A completed turn carries no error in the protocol; one that does is shown with it, as an error.
    [
      "completed",
      (reason: string | undefined): TurnEnd => ({
        isSuccess: reason === undefined,
        stopReason: "end_turn",
        error: reason,
      }),
    ],
    // Stopped: a result with stop reason `cancelled`, an error only when Codex said why.
    [
      "interrupted",
      (reason: string | undefined): TurnEnd => ({ isSuccess: false, stopReason: "cancelled", error: reason }),
    ],
    [
      "failed",
      (reason: string | undefined): TurnEnd => ({
        isSuccess: false,
        stopReason: "end_turn",
        error: reason ?? "codex ended the turn as failed and gave no reason",
      }),
    ],
    // A turn Codex ends while calling it still in progress contradicts itself; it did not finish.
    [
      "inProgress",
      (reason: string | undefined): TurnEnd => ({
        isSuccess: false,
        stopReason: "end_turn",
        error: withReason("codex ended the turn while reporting it still in progress", reason),
      }),
    ],
  ]),
);

const STATUS_NAMES: ReadonlySet<string> = new Set(TURN_STATUSES);

function isCodexTurnStatus(status: string): status is CodexTurnStatus {
  return STATUS_NAMES.has(status);
}

/** The turn a `turn/completed` notice names, and how it says the turn ended. */
function turnOutcomeOf(params: JsonRecord): {
  readonly turnId: string | undefined;
  readonly outcome: TurnOutcome;
} {
  const turn = recordField(params, "turn");
  return {
    turnId: stringField(turn, "id") ?? stringField(params, "turnId"),
    outcome: {
      status: stringField(turn, "status"),
      error: stringField(recordField(turn, "error"), "message"),
    },
  };
}

/** What Desktop is told of a turn that ended with `outcome`. */
function turnEndOf(outcome: TurnOutcome): TurnEnd {
  const { status } = outcome;
  if (status !== undefined && isCodexTurnStatus(status)) {
    return END_OF(status)(outcome.error);
  }
  return {
    isSuccess: false,
    stopReason: "end_turn",
    error: withReason(
      `codex ended the turn with a status this session does not know (${status ?? "none"})`,
      outcome.error,
    ),
  };
}

export type { TurnEnd };
export { turnEndOf, turnOutcomeOf };
