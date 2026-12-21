import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { answeredTurn, desktopResult, witnessed } from "./_check-interaction-witness.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { answerQuestion } from "./check-questions.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";
import type { Observation, ObservationSource, SentMessage, SentRequest } from "./check-timeline.types.ts";

/*
 * A question is answered from what a run saw, and from nothing else. This protects the person's reading of the
 * report: a pass only when every measure came in within its bound; a failure that says what the message was
 * waiting behind when its bound ran out; and "unanswered", never a pass, when the agent did not do what the
 * scenario needed or the check stopped watching before the bound.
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

function given(at: number, message: SentMessage): Observation {
  return seen(at, "toAgent", {
    method: "session/prompt",
    id: message.uuid,
    params: { prompt: [{ text: message.marker }] },
  });
}

function read(at: number, message: SentMessage): Observation {
  return seen(at, "transcript", { type: "USER_INPUT", content: `Seatd check ${message.marker}.` });
}

function replied(at: number, word: string): Observation {
  return seen(at, "desktopOut", { type: "assistant", message: { content: [{ type: "text", text: word }] } });
}

function background(at: number): Observation {
  const update = { sessionUpdate: "tool_call", toolCallId: "t1", title: "sleep 45", status: "pending" };
  return seen(at, "fromAgent", { method: "session/update", params: { update } });
}

function runOf(run: Partial<ScenarioRun> & Pick<ScenarioRun, "name" | "endAt">): ScenarioRun {
  return {
    first: FIRST,
    steered: undefined,
    later: undefined,
    sendNow: undefined,
    anchorAt: 0,
    stopped: undefined,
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
    given(at.given, LATER),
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

test("a turn Desktop is never told ended fails, naming the background command and the open turn", () => {
  const at = { given: 5, background: 400, reply: 1000, end: 60_000 };
  const timeline = [
    sent(0, FIRST),
    given(at.given, FIRST),
    background(at.background),
    replied(at.reply, "DONE"),
  ];

  const answer = answerQuestion(timeline, {
    check: CHECK,
    run: runOf({ name: "parallelCommands", endAt: at.end }),
  });

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[0]).toMatchObject({ isEndSeen: false, ms: at.end - at.reply, verdict: "failed" });
  expect(answer.measures[0]?.waitingBehind).toEqual([
    "the prompt for the first message, given to the agent 11.0 s before and not answered",
    'the agent\'s "sleep 45", running for 10.6 s',
    "a turn Desktop has had no result for in 11.0 s",
  ]);
});

test("Send now answered only after the turn fails, behind the unanswered request and the steered prompt", () => {
  const at = {
    given: 4,
    background: 2000,
    steered: 5000,
    steeredGiven: 5004,
    sendNow: 5100,
    laterSent: 17_500,
    answered: 92_000,
    laterGiven: 95_000,
    end: 100_000,
  };
  const timeline = [
    sent(0, FIRST),
    given(at.given, FIRST),
    background(at.background),
    sent(at.steered, STEERED),
    given(at.steeredGiven, STEERED),
    seen(
      at.sendNow,
      "desktopIn",
      wireObject([
        ["type", "control_request"],
        ["request_id", SEND_NOW.requestId],
      ]),
    ),
    sent(at.laterSent, LATER),
    seen(at.answered, "desktopOut", {
      type: "control_response",
      response: wireObject([["request_id", SEND_NOW.requestId]]),
    }),
    given(at.laterGiven, LATER),
  ];
  const run = runOf({ name: "sendNow", steered: STEERED, later: LATER, sendNow: SEND_NOW, endAt: at.end });

  const answer = answerQuestion(timeline, { check: CHECK, run });

  expect(answer.verdict).toBe("failed");
  expect(answer.measures.map((measure) => [measure.name, measure.verdict, measure.ms])).toEqual([
    ["Send now answered", "failed", at.answered - at.sendNow],
    ["given to the agent", "failed", at.laterGiven - at.laterSent],
  ]);
  expect(answer.measures[0]?.waitingBehind.slice(0, 2)).toEqual([
    "Desktop's control request, unanswered for 3.0 s",
    "the prompt for the first message, given to the agent 8.1 s before and not answered",
  ]);
});

test("a scenario the agent never replied in is unanswered, not passed", () => {
  const at = { given: 4, end: 300_000 };
  const answer = answerQuestion([sent(0, FIRST), given(at.given, FIRST)], {
    check: CHECK,
    run: runOf({
      name: "parallelCommands",
      endAt: at.end,
      stopped: "the agent did not reply DONE within 300 s",
    }),
  });

  expect(answer.verdict).toBe("unanswered");
  expect(answer.measures[0]?.note).toBe("the agent never replied DONE");
});

test("a mid-turn message sent after the turn already ended asks nothing and is unanswered", () => {
  const at = { result: 3000, laterSent: 8000, given: 8002, read: 9000, end: 20_000 };
  const timeline = [
    sent(0, FIRST),
    seen(at.result, "desktopOut", { type: "result" }),
    sent(at.laterSent, LATER),
    given(at.given, LATER),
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
    given(at.given, LATER),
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
