import { expect, test } from "bun:test";
import { answeredIdOf, cancelledCardOf, type Trace } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { runQuietModel } from "./_acp-session-quiet-model.ts";
import type { QuietOp } from "./_acp-session-quiet-ops.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * A card `agy` or the translator opens holds the person's messages, and nothing else: a change sent after a message
 * waiting for it is made at once, and the message runs once the card closes, however it closes, as soon as it does.
 * Send now on such a message sends it in place of an answer, so its `applied` is true. Each sequence is one a review
 * of the card rule found, and each waited, on that rule, until Desktop's input closed; a model change was already
 * made at once, and its test keeps the order a mode change now has too.
 */

const USER: ModelOp = { kind: "user" };
const LATER: ModelOp = { kind: "user", priority: "later" };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
const ASK: ModelOp = {
  kind: "ask",
  method: "session/request_permission",
  isIdReused: false,
  isUnread: false,
};

function indexOf(trace: Trace, isIt: (event: Trace[number]) => boolean): number {
  return trace.findIndex(isIt);
}

function opsEndOf(trace: Trace): number {
  return indexOf(trace, (event) => event.kind === "ops_end");
}

/** The id of Desktop's first request of `subtype`. */
function idOf(trace: Trace, subtype: string): string | undefined {
  for (const event of trace) {
    if (event.kind === "control" && event.request.subtype === subtype) {
      return event.id;
    }
  }
  return undefined;
}

/** Where Desktop's request of `subtype` was answered, or -1. */
function answerOf(trace: Trace, subtype: string): number {
  const id = idOf(trace, subtype);
  return indexOf(trace, (event) => event.kind === "frame" && answeredIdOf(event.line) === id);
}

/** What Desktop's request of `subtype` was answered with. */
function answerBodyOf(trace: Trace, subtype: string): JsonRecord | undefined {
  const answer = trace[answerOf(trace, subtype)];
  if (answer?.kind !== "frame") {
    return undefined;
  }
  return recordField(recordField(answer.line, "response"), "response");
}

/** Where `agy` was given the last message Desktop sent, or -1. */
function lastGivenOf(trace: Trace): number {
  const last = trace.findLast((event) => event.kind === "user");
  return indexOf(
    trace,
    (event) => event.kind === "prompt" && last?.kind === "user" && event.message === last.uuid,
  );
}

function isBeforeEnd(trace: Trace, at: number): boolean {
  return at >= 0 && at < opsEndOf(trace);
}

/** Whether Desktop was told to close a card before the run's operations were over. */
function isCardClosedInRun(trace: Trace): boolean {
  const end = opsEndOf(trace);
  return trace.some(
    (event, at) => at < end && event.kind === "frame" && cancelledCardOf(event.line) !== undefined,
  );
}

/** A slow `agy`, a model change waiting, two turns, then `agy`'s card with a message waiting for it. */
function cardHoldingMessage(mode: string): readonly ModelOp[] {
  return [
    { kind: "slow_open", isSlow: true },
    USER,
    LATER,
    { kind: "initialize" },
    { kind: "set_model", isOffered: false, pick: 0 },
    END_TURN,
    USER,
    END_TURN,
    END_TURN,
    ASK,
    { kind: "mode", mode },
    END_TURN,
    END_TURN,
  ];
}

test("a switch to dontAsk while a message waits for agy's card refuses the card at once, and the message runs", async () => {
  const { trace } = await runModel(cardHoldingMessage("dontAsk"));

  expect({
    isModeAnswered: isBeforeEnd(trace, answerOf(trace, "set_permission_mode")),
    isCardClosed: isCardClosedInRun(trace),
    isMessageGiven: isBeforeEnd(trace, lastGivenOf(trace)),
  }).toEqual({ isModeAnswered: true, isCardClosed: true, isMessageGiven: true });
});

test("a switch to plan while a message waits for agy's card reaches agy at once", async () => {
  const { trace } = await runModel(cardHoldingMessage("plan"));
  const modeSet = indexOf(trace, (event) => event.kind === "mode_set");

  expect({
    isModeAnswered: isBeforeEnd(trace, answerOf(trace, "set_permission_mode")),
    isModeSet: isBeforeEnd(trace, modeSet),
  }).toEqual({ isModeAnswered: true, isModeSet: true });
});

test("a model change sent after a message waiting for a card is made first, and the message runs on the answer", async () => {
  const { trace } = await runModel([
    USER,
    END_TURN,
    ASK,
    LATER,
    { kind: "set_model", isOffered: true, pick: 1 },
    { kind: "answer", pick: 0, isAllowed: true },
  ]);
  const answered = indexOf(trace, (event) => event.kind === "card_answer");
  const given = lastGivenOf(trace);

  expect({
    isChangeMadeBeforeTheAnswer: answerOf(trace, "set_model") < answered,
    isMessageGivenAfterTheAnswer: given > answered && isBeforeEnd(trace, given),
  }).toEqual({ isChangeMadeBeforeTheAnswer: true, isMessageGivenAfterTheAnswer: true });
});

test("agy withdrawing its question closes the card, answers agy, and runs the message that waited for it", async () => {
  const { trace } = await runModel([USER, END_TURN, ASK, LATER, { kind: "withdraw", pick: 0 }]);
  const asked = trace.find((event) => event.kind === "ask");
  const replied = indexOf(
    trace,
    (event) => event.kind === "reply" && asked?.kind === "ask" && event.id === asked.id,
  );

  expect({
    isCardClosed: isCardClosedInRun(trace),
    isAgyAnswered: isBeforeEnd(trace, replied),
    isMessageGiven: isBeforeEnd(trace, lastGivenOf(trace)),
  }).toEqual({ isCardClosed: true, isAgyAnswered: true, isMessageGiven: true });
});

/** A turn, then the translator's own start-session card, a message waiting for it, and how the card goes. */
function ownCardThen(close: QuietOp): readonly QuietOp[] {
  return [{ kind: "user" }, END_TURN, { kind: "start_session" }, LATER, close];
}

test("the translator's own card aborted by agy hanging up runs the message that waited for it", async () => {
  const { trace } = await runQuietModel(ownCardThen({ kind: "hang_up" }), false);

  expect(isBeforeEnd(trace, lastGivenOf(trace))).toBe(true);
});

test("the translator's own card timing out runs the message that waited for it", async () => {
  const { trace } = await runQuietModel(ownCardThen({ kind: "outwait" }), false);

  expect(isBeforeEnd(trace, lastGivenOf(trace))).toBe(true);
});

test("Send now on a message waiting for agy's card sends it in place of an answer, so applied is true", async () => {
  const found = await runModel([USER, END_TURN, ASK, LATER, { kind: "send_now", pick: 0 }]);
  const { trace } = found;

  // Given once: a wake that ran inside the close, before Send now moved the message, gave it to agy twice.
  expect(unexcused(found)).toEqual([]);
  expect({
    outcome: stringField(answerBodyOf(trace, "update_queued_message"), "outcome"),
    isCardClosed: isCardClosedInRun(trace),
    isMessageGiven: isBeforeEnd(trace, lastGivenOf(trace)),
  }).toEqual({ outcome: "applied", isCardClosed: true, isMessageGiven: true });
});

test("Send now on a message the runner took while agy's card opened sends it in place of an answer too", async () => {
  // agy is slow to take the plan mode, so the runner holds the message it took until the mode is in; the card opens.
  const found = await runModel([
    USER,
    END_TURN,
    { kind: "slow_open", isSlow: true },
    { kind: "mode", mode: "plan" },
    USER,
    ASK,
    { kind: "send_now", pick: 0 },
    { kind: "deliver" },
  ]);
  const { trace } = found;

  expect(unexcused(found)).toEqual([]);
  expect({
    outcome: stringField(answerBodyOf(trace, "update_queued_message"), "outcome"),
    isCardClosed: isCardClosedInRun(trace),
    isMessageGiven: isBeforeEnd(trace, lastGivenOf(trace)),
  }).toEqual({ outcome: "applied", isCardClosed: true, isMessageGiven: true });
});
