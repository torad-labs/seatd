import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { given, stepStarted } from "./_check-agy-records.ts";
import { answeredTurn, desktopResult, witnessed } from "./_check-interaction-witness.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { answerQuestion } from "./check-questions.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";
import { NOTHING_SENT } from "./check-send.service.ts";
import type { Observation, ObservationSource, SentMessage, SentRequest } from "./check-timeline.types.ts";

/*
 * A question is answered from what a run saw, and from nothing else. This protects the person's reading of the
 * report: a pass only when every measure came in within its bound; a failure that says what the message was
 * waiting behind when its bound ran out; and "unanswered", never a pass, when the agent did not do what the
 * scenario needed or the check stopped watching before the bound. And that Send now is judged on a message the agent
 * was handed: one it was never handed fails that first. Send now may stop the first message's turn and run the steered
 * message in one of its own: a later message sent while that turn runs is judged, and only one sent with no turn open
 * asks nothing.
 */

const CHECK: AgentCheck = readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
const FIRST: SentMessage = { label: "the first message", uuid: "u-first", marker: "m-first", reply: "DONE" };
const LATER: SentMessage = { label: "the later message", uuid: "u-later", marker: "m-later", reply: "PONG" };
const STEERED: SentMessage = {
  label: "the steered message",
  uuid: "u-steer",
  marker: "m-steer",
  reply: "ALPHA",
};
const SEND_NOW: SentRequest = { label: "Send now", requestId: "r-now" };
const HANDED = "the steered message handed over";

function readCheck(check: AgentCheck | undefined): AgentCheck {
  if (check === undefined) {
    throw new Error("the shipped check did not read");
  }
  return check;
}

function seen(at: number, source: ObservationSource, record: JsonRecord): Observation {
  return { at, source, record };
}

function sent(at: number, message: SentMessage): Observation {
  return seen(at, "desktopIn", { type: "user", uuid: message.uuid });
}

function read(at: number, message: SentMessage): Observation {
  return seen(at, "transcript", { type: "USER_INPUT", content: `Seatd check ${message.marker}.` });
}

function replied(at: number, word: string): Observation {
  return seen(at, "desktopOut", { type: "assistant", message: { content: [{ type: "text", text: word }] } });
}

/** A command sent to the background that has not given agy back its turn. */
function background(at: number): Observation {
  return stepStarted(at, { index: 2, command: "sleep 45" });
}

function runOf(run: Partial<ScenarioRun> & Pick<ScenarioRun, "name" | "endAt">): ScenarioRun {
  return {
    ...NOTHING_SENT,
    first: FIRST,
    anchorAt: 0,
    ...run,
  };
}

test("a turn that ends at the reply, and a next message given and read in time, passes", () => {
  const at = {
    background: 400,
    reply: 1000,
    result: 1500,
    laterSent: 2000,
    given: 2003,
    read: 12_000,
    end: 20_000,
  };
  const timeline = [
    sent(0, FIRST),
    background(at.background),
    replied(at.reply, "DONE"),
    ...witnessed(at.result, (told) => answeredTurn(told, { opener: FIRST.uuid, reply: "DONE" })),
    desktopResult(at.result, { uuid: FIRST.uuid }),
    sent(at.laterSent, LATER),
    ...given(at.given, LATER),
    read(at.read, LATER),
  ];

  const answer = answerQuestion(timeline, {
    check: CHECK,
    run: runOf({ name: "replyEndsTurn", later: LATER, endAt: at.end }),
  });

  expect(answer.id).toBe("turn-ends-at-reply");
  expect(answer.verdict).toBe("passed");
  expect(answer.measures.map((measure) => [measure.name, measure.ms])).toEqual([
    ["turn ended after the reply", at.result - at.reply],
    ["the first message's own turn answered it", undefined],
    ["given to the agent", at.given - at.laterSent],
    ["read by the agent", at.read - at.laterSent],
  ]);
});

test("parallel commands need a reply to be judged and a turn end to pass", () => {
  const at = { given: 5, background: 400, reply: 1000, end: 60_000, timeout: 300_000 };
  const waiting = [sent(0, FIRST), ...given(at.given, FIRST)];
  const silent = answerQuestion(waiting, {
    check: CHECK,
    run: runOf({
      name: "parallelCommands",
      endAt: at.timeout,
      stopped: "the agent did not reply DONE within 300 s",
    }),
  });
  expect(silent.verdict).toBe("unanswered");
  expect(silent.measures[0]?.note).toBe("the agent did not reply DONE within 300 s");
  const timeline = [...waiting, background(at.background), replied(at.reply, "DONE")];

  const answer = answerQuestion(timeline, {
    check: CHECK,
    run: runOf({ name: "parallelCommands", endAt: at.end }),
  });

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[0]).toMatchObject({ isEndSeen: false, ms: at.end - at.reply, verdict: "failed" });
  expect(answer.measures[0]?.waitingBehind).toEqual([
    "the first message, given to the agent 11.0 s before and not read",
    'the agent\'s "sleep 45", running for 10.6 s',
    "a turn Desktop has had no result for in 11.0 s",
  ]);
});

/** When each thing of the Send now run was seen. */
const SEND_NOW_AT = {
  given: 4,
  background: 2000,
  steered: 5000,
  steeredGiven: 5004,
  sendNow: 5100,
  stopped: 5110,
  steeredDone: 9000,
  laterSent: 17_500,
  laterGiven: 17_503,
  answered: 92_000,
  laterLate: 95_000,
  end: 100_000,
} as const;

/** The translator gave agy the message, which opened a turn. */
function opened(at: number, message: SentMessage): readonly Observation[] {
  return witnessed(at, ({ trace, connection }) => {
    trace.admit(message.uuid, { origin: "desktop", isAnonymous: false });
    trace.dispatch(connection, [message.uuid]);
    trace.openTurn(connection, message.uuid);
  });
}

/** The translator's answer to Send now. */
function nowAnswered(at: number): Observation {
  const response = wireObject([["request_id", SEND_NOW.requestId]]);
  return seen(at, "desktopOut", { type: "control_response", response });
}

/** A steered message handed over in the first message's turn, Send now pressed on it, and the later message sent. */
function sendNowRun(after: readonly Observation[]): readonly Observation[] {
  const at = SEND_NOW_AT;
  const request = wireObject([
    ["type", "control_request"],
    ["request_id", SEND_NOW.requestId],
  ]);
  return [
    sent(0, FIRST),
    ...opened(at.given, FIRST),
    background(at.background),
    sent(at.steered, STEERED),
    ...given(at.steeredGiven, STEERED),
    seen(at.sendNow, "desktopIn", request),
    ...after,
  ];
}

/** Send now answered at once: it stops the first message's turn, and the steered message opens the next. */
function steeredTurn(): readonly Observation[] {
  const at = SEND_NOW_AT;
  return [
    nowAnswered(at.sendNow),
    ...witnessed(at.sendNow, (told) =>
      answeredTurn(told, { opener: FIRST.uuid, reply: "Working", outcome: "interrupted" }),
    ),
    ...opened(at.stopped, STEERED),
  ];
}

/** Each measure of the question's answer: its name, its verdict and its time. */
function judged(timeline: readonly Observation[], run: ScenarioRun): readonly (readonly unknown[])[] {
  const { measures } = answerQuestion(timeline, { check: CHECK, run });
  return measures.map(({ name, verdict, ms }) => [name, verdict, ms]);
}

test("Send now answered only after the turn fails; a later message is judged in whichever turn it met, or none", () => {
  const at = SEND_NOW_AT;
  const run = runOf({ name: "sendNow", steered: STEERED, later: LATER, sendNow: SEND_NOW, endAt: at.end });
  const late = [sent(at.laterSent, LATER), nowAnswered(at.answered), ...given(at.laterLate, LATER)];
  const timeline = sendNowRun(late);

  const answer = answerQuestion(timeline, { check: CHECK, run });

  expect(answer.verdict).toBe("failed");
  expect(judged(timeline, run)).toEqual([
    [HANDED, "passed", at.steeredGiven - at.steered],
    ["Send now answered", "failed", at.answered - at.sendNow],
    ["given to the agent", "failed", at.laterLate - at.laterSent],
  ]);
  expect(answer.measures[1]?.waitingBehind.slice(0, 2)).toEqual([
    "Desktop's control request, unanswered for 3.0 s",
    "the first message, given to the agent 8.1 s before and not read",
  ]);
  const notHanded = timeline.filter(
    ({ source, record }) => source !== "driver" || record.input !== STEERED.uuid,
  );
  expect(judged(notHanded, run)[0]).toEqual([HANDED, "failed", at.end - at.steered]);

  const inTurn = [sent(at.laterSent, LATER), ...given(at.laterGiven, LATER)];
  expect(judged(sendNowRun([...steeredTurn(), ...inTurn]), run)).toEqual([
    [HANDED, "passed", at.steeredGiven - at.steered],
    ["Send now answered", "passed", 0],
    ["given to the agent", "passed", at.laterGiven - at.laterSent],
  ]);

  const over = witnessed(at.steeredDone, (told) =>
    answeredTurn(told, { opener: STEERED.uuid, reply: "ALPHA" }),
  );
  const none = answerQuestion(sendNowRun([...steeredTurn(), ...over, ...inTurn]), { check: CHECK, run });
  expect(none.verdict).toBe("unanswered");
  expect(none.measures[1]?.note).toBe("no turn was open when the later message was sent");
});

test("a mid-turn message sent after the turn already ended asks nothing and is unanswered", () => {
  const at = { result: 3000, laterSent: 8000, given: 8002, read: 9000, end: 20_000 };
  const timeline = [
    sent(0, FIRST),
    seen(at.result, "desktopOut", { type: "result" }),
    sent(at.laterSent, LATER),
    ...given(at.given, LATER),
    read(at.read, LATER),
  ];

  const answer = answerQuestion(timeline, {
    check: CHECK,
    run: runOf({ name: "midTurnForeground", later: LATER, endAt: at.end }),
  });

  expect(answer.verdict).toBe("unanswered");
  expect(answer.measures[0]?.note).toBe("the agent had finished its turn before the later message was sent");
});

test("a measure the check stopped watching before its bound is unanswered, not failed", () => {
  const at = { background: 500, laterSent: 9000, given: 9002, end: 20_000 };
  const timeline = [
    sent(0, FIRST),
    background(at.background),
    sent(at.laterSent, LATER),
    ...given(at.given, LATER),
  ];

  const answer = answerQuestion(timeline, {
    check: CHECK,
    run: runOf({ name: "midTurnBackground", later: LATER, endAt: at.end }),
  });

  expect(answer.verdict).toBe("unanswered");
  expect(answer.measures.map((measure) => [measure.name, measure.verdict, measure.isInformation])).toEqual([
    ["given to the agent", "passed", false],
    ['read after the agent\'s "sleep 45" ended', "unanswered", false],
    ["read by the agent", "passed", true],
  ]);
  expect(answer.measures[1]?.note).toBe(
    'the agent\'s "sleep 45" had not ended when the check stopped watching',
  );
});
