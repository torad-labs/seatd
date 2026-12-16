import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import { resultOf, type Trace } from "./_acp-model-trace.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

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

/** Where the result naming message `uuid` sits, and whether it is an error; none when no result names it. */
function messageResultOf(
  trace: Trace,
  uuid: string | undefined,
): { readonly at: number; readonly isError: boolean } | undefined {
  for (const [at, event] of trace.entries()) {
    if (event.kind === "frame") {
      const result = resultOf(event.line);
      if (result !== undefined && result.uuid === uuid) {
        return { at, isError: result.isError };
      }
    }
  }
  return undefined;
}

/**
 * Message `uuid` opened a turn whose prompt `agy` refused at the door, a refusal the translator read only after it had
 * steered another message into the turn, and the turn ended as a success (#89).
 */
function isOpenerRefusedAfterSteer(trace: Trace, uuid: string | undefined): boolean {
  const given = trace.findIndex((event) => event.kind === "prompt" && event.message === uuid);
  const opener = trace[given];
  if (opener?.kind !== "prompt") {
    return false;
  }
  const refusedAt = trace.findIndex(
    (event) => event.kind === "prompt_end" && event.prompt === opener.prompt && event.ending === "refused",
  );
  const isSteeredBefore = trace
    .slice(given + 1, refusedAt)
    .some((event) => event.kind === "prompt" && event.launch === opener.launch && event.message !== uuid);
  return refusedAt > given && isSteeredBefore && messageResultOf(trace, uuid)?.isError === false;
}

/** The errors Desktop's permission-mode changes were answered with, each where its answer sits in the trace. */
function modeErrorsOf(trace: Trace): readonly { readonly at: number; readonly error: string }[] {
  const modeIds = new Set<string>();
  const errors: { readonly at: number; readonly error: string }[] = [];
  for (const [at, event] of trace.entries()) {
    if (event.kind === "control" && stringField(event.request, "subtype") === "set_permission_mode") {
      modeIds.add(event.id);
    }
    if (event.kind === "frame") {
      const answered = answeredErrorOf(event.line);
      if (answered !== undefined && modeIds.has(answered.id)) {
        errors.push({ at, error: answered.error });
      }
    }
  }
  return errors;
}

/**
 * Message `uuid` was failed with the error a permission-mode change was answered with, though an `agy` took its model
 * after that answer and before the message's result: the mode change's failed revive, not `agy`, failed the message.
 */
function isFailedAfterModeRevive(trace: Trace, uuid: string | undefined): boolean {
  const result = messageResultOf(trace, uuid);
  const closing = trace[result?.at ?? -1];
  if (result?.isError !== true || closing?.kind !== "frame") {
    return false;
  }
  const said = stringField(closing.line, "result") ?? "";
  return modeErrorsOf(trace).some(
    (mode) =>
      mode.at < result.at &&
      said.includes(mode.error) &&
      trace
        .slice(mode.at, result.at)
        .some((event) => event.kind === "config" && event.option === "model" && event.refusal === undefined),
  );
}

/** The request a `control_response` frame answered with an error, and that error. */
function answeredErrorOf(line: JsonRecord): { readonly id: string; readonly error: string } | undefined {
  const response = recordField(line, "response");
  const id = stringField(response, "request_id");
  const error = stringField(response, "error");
  if (stringField(response, "subtype") !== "error" || id === undefined || error === undefined) {
    return undefined;
  }
  return { id, error };
}

export {
  isCancelledAsSuccess,
  isDrainHeldAtClose,
  isDrainHeldAtExit,
  isFailedAfterModeRevive,
  isOpenerRefusedAfterSteer,
  isOpenerResentOverSteer,
  isSteerLostToRelaunch,
};
