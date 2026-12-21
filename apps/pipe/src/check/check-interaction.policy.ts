import { stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { type InteractionWitness, readWitness, wordDigestsOf } from "./check-interaction-record.policy.ts";
import type { Measure, Verdict } from "./check-result.types.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/*
 * Whether the first message was answered by its own turn, judged from the driver witness and Desktop's results, never
 * from words alone: a reply holding the asked-for word passes only as the final reply of the one turn the first
 * message opened, entered on the same connection and ended in success, with Desktop given one result for the message
 * that is no error. A result of `agy`'s own turn, of another message, or of none, satisfies nothing, whatever it
 * says. A run that kept no witness, as one recorded before the witness existed, cannot say whose turn it was: its
 * answer is unavailable, not passed.
 */

const NAME = "the first message's own turn answered it";

function judged(verdict: Verdict, note: string): Measure {
  return {
    name: NAME,
    ms: undefined,
    isEndSeen: true,
    boundMs: undefined,
    isInformation: false,
    verdict,
    note,
    waitingBehind: [],
  };
}

function witnessesOf(timeline: readonly Observation[]): readonly InteractionWitness[] {
  return timeline
    .filter((observation) => observation.source === "driver")
    .map((observation) => readWitness(observation.record))
    .filter((witness): witness is InteractionWitness => witness !== undefined);
}

function desktopResultsOf(timeline: readonly Observation[], uuid: string): readonly JsonRecord[] {
  return timeline
    .filter((observation) => observation.source === "desktopOut" && observation.record.type === "result")
    .map((observation) => observation.record)
    .filter((record) => stringField(record, "user_message_uuid") === uuid);
}

/** Why the one successful turn the first message opened is not its answer; nothing when it is. */
function turnFaultOf(
  witnesses: readonly InteractionWitness[],
  input: { readonly turn: InteractionWitness; readonly first: SentMessage },
): string | undefined {
  const { turn, first } = input;
  const entered = witnesses.find(
    (witness) =>
      witness.kind === "input" &&
      witness.status === "entered" &&
      witness.input === first.uuid &&
      witness.trace === turn.trace &&
      witness.turn === turn.turn,
  );
  if (turn.evidence === undefined || entered === undefined) {
    return "nothing confirmed the first message entered its turn";
  }
  if (entered.generation !== turn.generation) {
    return "the first message entered its turn on another connection than the turn ended on";
  }
  if (turn.reply === undefined) {
    return "its turn ended with no reply";
  }
  const words = new Set(turn.reply.words);
  if (!wordDigestsOf(turn.salt, first.reply).every((word) => words.has(word))) {
    return `its turn's final reply did not say ${first.reply}`;
  }
  return undefined;
}

function desktopFaultOf(timeline: readonly Observation[], first: SentMessage): string | undefined {
  const results = desktopResultsOf(timeline, first.uuid);
  if (results.length === 0) {
    return "Desktop was given no result for the first message";
  }
  if (results.length > 1) {
    return `Desktop was given ${results.length} results for the first message`;
  }
  if (results.some((result) => result.is_error !== false)) {
    return "Desktop's result for the first message is an error";
  }
  return undefined;
}

/** Whether the first message's own turn answered it, from the witness and Desktop's results in `timeline`. */
function firstAnswerMeasure(timeline: readonly Observation[], first: SentMessage): Measure {
  const witnesses = witnessesOf(timeline);
  if (witnesses.length === 0) {
    return judged("unanswered", "identity unavailable: the run kept no driver witness");
  }
  const ended = witnesses.filter(
    (witness) => witness.kind === "turn" && witness.status === "ended" && witness.opener === first.uuid,
  );
  const succeeded = ended.filter((witness) => witness.outcome === "succeeded");
  const [turn] = succeeded;
  if (turn === undefined && ended.length === 0) {
    return judged("unanswered", "no turn the first message opened ended");
  }
  if (turn === undefined) {
    const outcomes = ended.map((witness) => witness.outcome ?? "unknown").join(", ");
    return judged("failed", `the first message's turn ended ${outcomes}, not in success`);
  }
  if (succeeded.length > 1) {
    return judged("failed", `${succeeded.length} turns the first message opened ended in success`);
  }
  const fault = turnFaultOf(witnesses, { turn, first }) ?? desktopFaultOf(timeline, first);
  if (fault !== undefined) {
    return judged("failed", fault);
  }
  return judged(
    "passed",
    `its turn's final reply said ${first.reply}, and Desktop's one result for it succeeded`,
  );
}

export { firstAnswerMeasure };
