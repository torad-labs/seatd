import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import { resultOf, type Trace } from "./_acp-model-trace.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * The conditions under which a known violation is the known one, each read from a run's trace for the one request or
 * message the violation is about. The same violation about anything else, or in any other state, still fails.
 */

/** Where the last `result` Desktop got sits in the trace, when it names no message: a turn `agy` began itself. */
function lastSelfTurnResult(trace: Trace): number | undefined {
  let last: { readonly at: number; readonly uuid: string | null } | undefined;
  for (const [at, event] of trace.entries()) {
    if (event.kind === "frame") {
      const result = resultOf(event.line);
      if (result !== undefined) {
        last = { at, uuid: result.uuid };
      }
    }
  }
  if (last?.uuid !== null) {
    return undefined;
  }
  return last.at;
}

/** The updates with which `agy` begins a turn of its own when none runs (`acp-wakeup.service.ts`). */
const SELF_TURN_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);

/**
 * The launcher's drain `id` was sent while the turn `agy` began itself, whose result sits at `resultAt`, was open:
 * after the first update that could begin it since the result before it.
 */
function isDrainOfSelfTurn(trace: Trace, id: string | undefined, resultAt: number): boolean {
  const before = trace.slice(0, resultAt);
  const previousResult = before.findLastIndex(
    (event) => event.kind === "frame" && resultOf(event.line) !== undefined,
  );
  const begunAt = before.findIndex(
    (event, at) => at > previousResult && event.kind === "update" && SELF_TURN_UPDATES.has(event.update),
  );
  return (
    begunAt >= 0 &&
    before.some(
      (event, at) =>
        at > begunAt &&
        event.kind === "control" &&
        event.id === id &&
        stringField(event.request, "subtype") === TRANSLATOR_DRAIN,
    )
  );
}

/** What Desktop or `agy` does that would end a turn `agy` began itself, or start another. */
const ACTS: ReadonlySet<string> = new Set(["user", "control", "card_answer", "said", "ask", "prompt"]);

/**
 * Drain `id` was held by a turn `agy` began itself, which was still open when Desktop's input closed, and the
 * session's own close ended it: the last result Desktop got names no message, came after the input closed, and nothing
 * acted in between.
 */
function isDrainHeldAtClose(trace: Trace, id: string | undefined): boolean {
  const closedAt = trace.findIndex((event) => event.kind === "input_closed");
  const resultAt = lastSelfTurnResult(trace);
  if (closedAt < 0 || resultAt === undefined || resultAt < closedAt) {
    return false;
  }
  const isQuiet = !trace
    .slice(closedAt, resultAt)
    .some((event) => event.kind === "exited" || ACTS.has(event.kind));
  return isQuiet && isDrainOfSelfTurn(trace, id, resultAt);
}

/** What starts a turn: Desktop's message, or `agy` at work. Controls are left out (see below). */
const TURN_STARTS: ReadonlySet<string> = new Set(["user", "said", "ask", "prompt"]);

/**
 * Drain `id` was held by a turn `agy` began itself, which `agy` exiting ended, and no turn ran after it: the last
 * result Desktop got names no message, `agy` exited just before it, and no message was sent nor anything said or asked
 * from then on. Desktop controls may follow: whether one runs the action runner (a queued one does, `interrupt` does
 * not) is the translator's detail, and a regression there still shows in every run whose drain no turn of `agy`'s
 * held.
 */
function isDrainHeldAtExit(trace: Trace, id: string | undefined): boolean {
  const resultAt = lastSelfTurnResult(trace);
  if (resultAt === undefined) {
    return false;
  }
  const exitAt = trace.slice(0, resultAt).findLastIndex((event) => event.kind === "exited");
  const isEndedByExit = exitAt >= 0 && !trace.slice(exitAt, resultAt).some((event) => ACTS.has(event.kind));
  const isLast = !trace.slice(exitAt).some((event) => TURN_STARTS.has(event.kind));
  return isEndedByExit && isLast && isDrainOfSelfTurn(trace, id, resultAt);
}

interface PromptGiven {
  readonly launch: number;
  readonly prompt: number;
  readonly message: string | undefined;
}

/**
 * The turns `agy` exited in before answering a message steered into them, whose opening message was sent to a later
 * `agy` while the steered one never was: each as its steered and its opening message.
 */
function steersLostToRelaunch(
  trace: Trace,
): readonly { readonly steered: string | undefined; readonly opener: string | undefined }[] {
  const exited = new Set<number>();
  const endings = new Map<number, string>();
  const prompts: PromptGiven[] = [];
  for (const event of trace) {
    if (event.kind === "exited") {
      exited.add(event.launch);
    } else if (event.kind === "prompt_end") {
      endings.set(event.prompt, event.ending);
    } else if (event.kind === "prompt") {
      prompts.push(event);
    }
  }
  const isGivenLater = (given: PromptGiven): boolean =>
    prompts.some((later) => later.message === given.message && later.prompt > given.prompt);
  const lost = prompts.filter(
    (given) => exited.has(given.launch) && endings.get(given.prompt) === "ended" && !isGivenLater(given),
  );
  return lost.flatMap((steered) =>
    prompts
      .filter(
        (opener) =>
          opener.launch === steered.launch &&
          opener.prompt < steered.prompt &&
          prompts.some((resent) => resent.message === opener.message && resent.launch > steered.launch),
      )
      .map((opener) => ({ steered: steered.message, opener: opener.message })),
  );
}

/** Message `uuid` was steered into a turn `agy` exited in, and only the turn's opening message went to the next `agy`. */
function isSteerLostToRelaunch(trace: Trace, uuid: string | undefined): boolean {
  return steersLostToRelaunch(trace).some((lost) => lost.steered === uuid);
}

/** Message `uuid` opened a turn `agy` exited in, and went to the next `agy` while a message steered into it did not. */
function isOpenerResentOverSteer(trace: Trace, uuid: string | undefined): boolean {
  return steersLostToRelaunch(trace).some((lost) => lost.opener === uuid);
}

/** The result naming message `uuid` is a success that gives `agy`'s `cancelled` as its stop reason. */
function isCancelledAsSuccess(trace: Trace, uuid: string | undefined): boolean {
  return trace.some(
    (event) =>
      event.kind === "frame" &&
      resultOf(event.line)?.uuid === uuid &&
      event.line.is_error === false &&
      stringField(event.line, "stop_reason") === "cancelled",
  );
}

/**
 * Message `uuid` opened a turn, a later message was steered into that turn, and only then did `agy` refuse the
 * opening message's prompt: its last prompt was refused after another message's prompt was given.
 */
function isOpenerRefusedUnderSteer(trace: Trace, uuid: string | undefined): boolean {
  const givenAt = trace.findLastIndex((event) => event.kind === "prompt" && event.message === uuid);
  const given = trace[givenAt];
  if (given?.kind !== "prompt") {
    return false;
  }
  const refusedAt = trace.findIndex(
    (event) => event.kind === "prompt_end" && event.prompt === given.prompt && event.ending === "refused",
  );
  return (
    refusedAt > givenAt &&
    trace.slice(givenAt, refusedAt).some((event) => event.kind === "prompt" && event.message !== uuid)
  );
}

export {
  isCancelledAsSuccess,
  isDrainHeldAtClose,
  isDrainHeldAtExit,
  isOpenerRefusedUnderSteer,
  isOpenerResentOverSteer,
  isSteerLostToRelaunch,
};
