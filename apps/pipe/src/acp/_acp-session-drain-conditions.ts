import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import { resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * When an unanswered `seatd_drain_before_replace` is the known one (#86): held by a turn `agy` began itself, which the
 * session's close or `agy`'s exit ended without answering it. Read from a run's trace for the one drain concerned.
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

/** Where the frame answering Desktop's control `id` sits; none while it is unanswered. */
function answeredAt(trace: Trace, id: string): number | undefined {
  const at = trace.findIndex(
    (event) =>
      event.kind === "frame" &&
      event.line.type === "control_response" &&
      stringField(recordField(event.line, "response"), "request_id") === id,
  );
  if (at < 0) {
    return undefined;
  }
  return at;
}

/**
 * Whether another Desktop control than `id`, sent before `begunAt`, was still unanswered there and was answered before
 * `resultAt`: work a drain waited on while the turn `agy` began itself was open. One never answered is its own fault.
 */
function isOtherControlPending(
  trace: Trace,
  id: string | undefined,
  begunAt: number,
  resultAt: number,
): boolean {
  return trace.slice(0, begunAt).some((event) => {
    if (event.kind !== "control" || event.id === id) {
      return false;
    }
    const at = answeredAt(trace, event.id);
    return at !== undefined && at > begunAt && at < resultAt;
  });
}

/** Whether the frame is a result that ends a turn: not a Stop's answer for a message `agy` was never given (#119). */
function isTurnResult(trace: Trace, event: TraceEvent): boolean {
  if (event.kind !== "frame") {
    return false;
  }
  const result = resultOf(event.line);
  if (result === undefined) {
    return false;
  }
  const isGiven = trace.some((seen) => seen.kind === "prompt" && seen.message === result.uuid);
  return isGiven || !result.isStopped;
}

/**
 * Where the turn `agy` began itself, whose result sits at `resultAt`, began: the first update that could begin it since
 * the result before it; -1 when none did.
 */
function selfTurnBegunAt(trace: Trace, resultAt: number): number {
  const before = trace.slice(0, resultAt);
  const previousResult = before.findLastIndex((event) => isTurnResult(trace, event));
  return before.findIndex(
    (event, at) => at > previousResult && event.kind === "update" && SELF_TURN_UPDATES.has(event.update),
  );
}

/**
 * The launcher's drain `id` was held by the turn `agy` began itself, whose result sits at `resultAt`: sent while that
 * turn was open, or sent earlier and still waiting when the turn began, on another Desktop control not yet answered.
 */
function isDrainOfSelfTurn(trace: Trace, id: string | undefined, resultAt: number): boolean {
  const begunAt = selfTurnBegunAt(trace, resultAt);
  const sent: number[] = [];
  for (const [at, event] of trace.slice(0, resultAt).entries()) {
    if (
      event.kind === "control" &&
      event.id === id &&
      stringField(event.request, "subtype") === TRANSLATOR_DRAIN
    ) {
      sent.push(at);
    }
  }
  if (begunAt < 0 || sent.length === 0) {
    return false;
  }
  return sent.some((at) => at > begunAt) || isOtherControlPending(trace, id, begunAt, resultAt);
}

/** What Desktop or `agy` does that would end a turn `agy` began itself, or start another. */
const ACTS: ReadonlySet<string> = new Set(["user", "control", "card_answer", "said", "ask", "prompt"]);

/** What could end or replace a turn `agy` began itself once Desktop's input closed, other than the session's close. */
const CLOSE_RIVALS: ReadonlySet<string> = new Set(["exited", "user", "control", "card_answer", "prompt"]);

/**
 * Drain `id` was held by a turn `agy` began itself, which was open after Desktop's input closed, and the session's
 * own close ended it: the last result Desktop got names no message, came after the input closed, and from the later
 * of the close and the turn's start nothing but `agy`'s own work in that turn came before it. A change still held when
 * the input closed keeps the session open, and `agy` may finish a turn, begin its own, speak or ask meanwhile; none of
 * that ends its own turn.
 */
function isDrainHeldAtClose(trace: Trace, id: string | undefined): boolean {
  const closedAt = trace.findIndex((event) => event.kind === "input_closed");
  const resultAt = lastSelfTurnResult(trace);
  if (closedAt < 0 || resultAt === undefined || resultAt < closedAt) {
    return false;
  }
  const quietFrom = Math.max(closedAt, selfTurnBegunAt(trace, resultAt));
  const isQuiet = !trace.slice(quietFrom, resultAt).some((event) => CLOSE_RIVALS.has(event.kind));
  return isQuiet && isDrainOfSelfTurn(trace, id, resultAt);
}

/**
 * What starts a turn: Desktop's message, or `agy` at work. Controls are left out (see below), and so is a permission
 * ask of `agy`'s: outside a turn it opens none (only an update does, `handleUnsolicitedAcpUpdate`) and runs no action.
 */
const TURN_STARTS: ReadonlySet<string> = new Set(["user", "said", "prompt"]);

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

export { isDrainHeldAtClose, isDrainHeldAtExit };
