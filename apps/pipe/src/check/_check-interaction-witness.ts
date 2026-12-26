import { createInteractionTrace, type InteractionTrace } from "../acp/acp-interaction.service.ts";
import type { InteractionFact, TurnOutcome } from "../acp/acp-interaction.types.ts";
import { isInteractionFact } from "../acp/acp-interaction-kinds.policy.ts";
import type { SessionFact } from "../acp/acp-interaction-work.types.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { witnessRecordOf } from "./check-interaction-record.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * Driver witnesses for the check's judging tests, made by the real interaction trace from what a test says happened,
 * and kept as the translator keeps them: so a test's timeline holds only what a real run could.
 */

const SALT = "salt-of-the-test";

interface Told {
  readonly trace: InteractionTrace;
  /** The connection the trace was told of first, and a second it may be given after. */
  readonly connection: object;
  readonly next: object;
}

/** The witness observations of what `tell` says happened, each kept at `at`. */
function witnessed(at: number, tell: (told: Told) => void): readonly Observation[] {
  const facts: InteractionFact[] = [];
  const trace = createInteractionTrace({
    source: "session-1",
    observe: (fact: SessionFact): void => {
      if (isInteractionFact(fact)) {
        facts.push(fact);
      }
    },
  });
  const connection = {};
  trace.bind(connection, undefined);
  tell({ trace, connection, next: {} });
  return facts.map((fact) => ({ at, source: "driver", record: witnessRecordOf(fact, SALT) }));
}

/** A turn `opener` opened on `connection`, confirmed by `agy`'s end unless said otherwise, that said `reply`. */
function answeredTurn(
  told: Told,
  turn: {
    readonly opener: string | null;
    readonly reply: string;
    readonly outcome?: TurnOutcome;
    readonly isConfirmed?: boolean;
    readonly connection?: object;
  },
): void {
  const { trace } = told;
  const connection = turn.connection ?? told.connection;
  if (turn.opener !== null) {
    trace.admit(turn.opener, { origin: "desktop", isAnonymous: false });
    trace.dispatch(connection, [turn.opener]);
  }
  trace.openTurn(connection, turn.opener);
  trace.turnOutput(connection, { kind: "text", text: turn.reply });
  if (turn.opener !== null && turn.isConfirmed !== false) {
    trace.confirm(connection, { input: turn.opener, evidence: "protocol" });
  }
  trace.endTurn(connection, {
    opener: turn.opener,
    outcome: turn.outcome ?? "succeeded",
    stopReason: "end_turn",
  });
}

/** Desktop's result for `uuid` (none for a turn no message opened), as the bridge writes it. */
function desktopResult(
  at: number,
  result: { readonly uuid: string | undefined; readonly isError?: boolean; readonly said?: string },
): Observation {
  const record: JsonRecord = wireObject([
    ["type", "result"],
    ["subtype", "success"],
    ["user_message_uuid", result.uuid],
    ["is_error", result.isError === true],
    ["result", result.said ?? ""],
  ]);
  return { at, source: "desktopOut", record };
}

export { answeredTurn, desktopResult, witnessed };
