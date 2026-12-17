import { expect, test } from "bun:test";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { answerQuestion } from "./check-questions.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";
import type { Observation, ObservationSource, SentMessage } from "./check-timeline.types.ts";

/*
 * A message sent mid-turn is the agent's to read when the step it is in ends, as every agent reads one. This
 * protects that a long command of the agent's own never fails the check: the read is judged from the end of that
 * step, the time from the send is shown for information and never judged, and a read that does not follow the
 * step's end within its bound still fails.
 */

const CHECK: AgentCheck = readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
const FIRST: SentMessage = { label: "the first message", uuid: "u-first", marker: "m-first", reply: "DONE" };
const LATER: SentMessage = { label: "the later message", uuid: "u-later", marker: "m-later", reply: "PONG" };
const SLEEP = { id: "t-sleep", title: "sleep 45" };
/** How far past its bound a late read comes. */
const OVER = { ms: 1000 };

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

function stepStarted(at: number): Observation {
  const update = {
    sessionUpdate: "tool_call",
    toolCallId: SLEEP.id,
    title: SLEEP.title,
    status: "in_progress",
  };
  return seen(at, "fromAgent", { method: "session/update", params: { update } });
}

function stepEnded(at: number): Observation {
  const update = { sessionUpdate: "tool_call_update", toolCallId: SLEEP.id, status: "completed" };
  return seen(at, "fromAgent", { method: "session/update", params: { update } });
}

function waitingRun(endAt: number): ScenarioRun {
  return {
    name: "midTurnWaiting",
    first: FIRST,
    steered: undefined,
    later: LATER,
    sendNow: undefined,
    anchorAt: 0,
    endAt,
    stopped: undefined,
  };
}

function answerOf(timeline: readonly Observation[], endAt: number): ReturnType<typeof answerQuestion> {
  return answerQuestion(timeline, { check: CHECK, run: waitingRun(endAt) });
}

test("a message read soon after the agent's long command ended passes, its time from the send shown only", () => {
  const at = {
    stepStart: 2000,
    laterSent: 12_000,
    given: 12_010,
    stepEnd: 47_000,
    read: 52_400,
    end: 70_000,
  };
  const timeline = [
    sent(0, FIRST),
    stepStarted(at.stepStart),
    sent(at.laterSent, LATER),
    given(at.given, LATER),
    stepEnded(at.stepEnd),
    read(at.read, LATER),
  ];

  const answer = answerOf(timeline, at.end);

  expect(answer.verdict).toBe("passed");
  expect(
    answer.measures.map((measure) => [measure.name, measure.ms, measure.boundMs, measure.isInformation]),
  ).toEqual([
    ["given to the agent", at.given - at.laterSent, CHECK.bounds.givenMs, false],
    ['read after the agent\'s "sleep 45" ended', at.read - at.stepEnd, CHECK.bounds.afterStepMs, false],
    ["read by the agent", at.read - at.laterSent, undefined, true],
  ]);
});

test("a message not read within the bound after the agent's step ended fails", () => {
  const late = { afterStepMs: CHECK.bounds.afterStepMs + OVER.ms };
  const at = { stepStart: 2000, laterSent: 12_000, given: 12_010, stepEnd: 20_000, end: 120_000 };
  const timeline = [
    sent(0, FIRST),
    stepStarted(at.stepStart),
    sent(at.laterSent, LATER),
    given(at.given, LATER),
    stepEnded(at.stepEnd),
    read(at.stepEnd + late.afterStepMs, LATER),
  ];

  const answer = answerOf(timeline, at.end);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]).toMatchObject({ ms: late.afterStepMs, verdict: "failed" });
});

test("a message given while the agent was in no step is read against its bound from the moment it was given", () => {
  const late = { afterGivenMs: CHECK.bounds.afterStepMs + OVER.ms };
  const at = { laterSent: 12_000, given: 12_010, end: 120_000 };
  const timeline = [
    sent(0, FIRST),
    sent(at.laterSent, LATER),
    given(at.given, LATER),
    read(at.given + late.afterGivenMs, LATER),
  ];

  const answer = answerOf(timeline, at.end);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]).toMatchObject({ name: "read after it was given", ms: late.afterGivenMs });
});
