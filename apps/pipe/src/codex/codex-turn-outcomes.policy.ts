import type { JsonRecord } from "../acp/acp.types.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { TurnOutcome } from "./codex-running-turn.policy.ts";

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

/**
 * Why the turn ended badly: the error Codex gave the turn, the reason its `error` notice gave before it ended, and
 * Codex's refusal to stop it. Codex refuses a stop only for a turn that has already ended, so the refusal is no reason
 * for a turn Codex says completed or was stopped, and comes last for one it says did not complete.
 */
interface Reasons {
  readonly own: string | undefined;
  readonly noticed: string | undefined;
  readonly stopRefused: string | undefined;
}

type EndOf = (reasons: Reasons) => TurnEnd;

function withReason(what: string, reason: string | undefined): string {
  if (reason === undefined) {
    return what;
  }
  return `${what}: ${reason}`;
}

const END_OF = readerOf<CodexTurnStatus, EndOf>(
  namingEvery<CodexTurnStatus, EndOf>()([
    // A completed turn carries no error in the protocol; one that does, or that Codex's notice said failed, is an error.
    // A stop Codex refused is not one: it refused because the turn had already ended, as this says.
    [
      "completed",
      ({ own, noticed }: Reasons): TurnEnd => {
        const error = own ?? noticed;
        return { isSuccess: error === undefined, stopReason: "end_turn", error };
      },
    ],
    // Stopped: a stopped turn's result (`acp-stop-reason.policy.ts`), carrying the error Codex gave the stopped turn
    // beside the interruption. A reason Codex's `error` notice gave before the stop is not why the turn ended, so a
    // turn the person stops after one ends only interrupted.
    [
      "interrupted",
      ({ own }: Reasons): TurnEnd => ({ isSuccess: false, stopReason: "cancelled", error: own }),
    ],
    [
      "failed",
      ({ own, noticed, stopRefused }: Reasons): TurnEnd => ({
        isSuccess: false,
        stopReason: "end_turn",
        error: own ?? noticed ?? stopRefused ?? "codex ended the turn as failed and gave no reason",
      }),
    ],
    // A turn Codex ends while calling it still in progress contradicts itself; it did not finish.
    [
      "inProgress",
      ({ own, noticed, stopRefused }: Reasons): TurnEnd => ({
        isSuccess: false,
        stopReason: "end_turn",
        error: withReason(
          "codex ended the turn while reporting it still in progress",
          own ?? noticed ?? stopRefused,
        ),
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
    return END_OF(status)({ own: outcome.error, noticed: outcome.noticed, stopRefused: outcome.stopRefused });
  }
  return {
    isSuccess: false,
    stopReason: "end_turn",
    error: withReason(
      `codex ended the turn with a status this session does not know (${status ?? "none"})`,
      outcome.error ?? outcome.noticed ?? outcome.stopRefused,
    ),
  };
}

export type { TurnEnd };
export { turnEndOf, turnOutcomeOf };
