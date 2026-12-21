import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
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
 * step's end within its bound still fails, as does one that comes only after the agent went on without it: to its
 * next step, its reply, or the turn's end (issue 174's symptom).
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

interface Step {
  readonly id: string;
  readonly title: string;
}

function stepStarted(at: number, step: Step = SLEEP): Observation {
  const update = {
    sessionUpdate: "tool_call",
    toolCallId: step.id,
    title: step.title,
    status: "in_progress",
  };
  return seen(at, "fromAgent", { method: "session/update", params: { update } });
}

function stepEnded(at: number, step: Step = SLEEP): Observation {
  const update = { sessionUpdate: "tool_call_update", toolCallId: step.id, status: "completed" };
  return seen(at, "fromAgent", { method: "session/update", params: { update } });
}

function replied(at: number, word: string): Observation {
  return seen(at, "desktopOut", { type: "assistant", message: { content: [{ type: "text", text: word }] } });
}

function backgroundRun(endAt: number): ScenarioRun {
  return {
    name: "midTurnBackground",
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
  return answerQuestion(timeline, { check: CHECK, run: backgroundRun(endAt) });
}

/** The background command finishes while the step already choosing its status call is still thinking. */
function delayedStatus(options: {
  readonly plannedAt: number;
  readonly task: string;
  readonly delay: number;
}): ReturnType<typeof answerQuestion> {
  const at = { start: 2000, given: 12_000, backgroundEnd: 47_000, status: 85_000, end: 140_000 };
  const status = { id: "wait", title: "task status" };
  const call = { name: "manage_task", args: wireObject([["TaskId", JSON.stringify(options.task)]]) };
  const update = {
    sessionUpdate: "tool_call",
    toolCallId: status.id,
    title: status.title,
    name: call.name,
    rawInput: wireObject([["TaskId", "background"]]),
  };
  const planner = wireObject([
    ["type", "PLANNER_RESPONSE"],
    ["created_at", new Date(options.plannedAt).toISOString()],
    ["tool_calls", [call]],
    ["status", "DONE"],
  ]);
  return answerQuestion(
    [
      sent(0, FIRST),
      stepStarted(at.start),
      sent(at.given, LATER),
      given(at.given, LATER),
      stepEnded(at.backgroundEnd),
      seen(at.status, "fromAgent", { method: "session/update", params: { update } }),
      seen(at.status + 1, "transcript", planner),
      stepEnded(at.status + 2, status),
      read(at.status + 2 + options.delay, LATER),
    ],
    { check: CHECK, run: { ...backgroundRun(at.end), name: "midTurnWaiting" } },
  );
}

test("a background exit does not end the planner step already choosing the wait, but a late read still fails", () => {
  const held = { plannedAt: 3000, task: "background", delay: 200 };
  const later = { ...held, plannedAt: 80_000 };
  const lateRead = { ...held, delay: CHECK.bounds.afterStepMs + 1 };
  expect(delayedStatus(held).measures[1]).toMatchObject({
    verdict: "passed",
    name: 'read after the agent\'s "task status" ended',
    ms: held.delay,
  });
  expect(delayedStatus(lateRead).verdict).toBe("failed");
  expect(delayedStatus(later).verdict).toBe("failed");
  expect(delayedStatus({ ...held, task: "another" }).verdict).toBe("failed");
});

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

test("a message given at once but read only after the agent's next steps, its reply and the turn's end fails", () => {
  const steps = { first: 1000, every: 8000, runs: 6000, count: 5 };
  const at = { laterSent: 9000, given: 9010, reply: 41_000, result: 41_100, read: 41_500, end: 90_000 };
  const commands = Array.from({ length: steps.count }, (_unused, index) => {
    const start = steps.first + index * steps.every;
    const step = { id: `c${String(index)}`, title: "sleep 6" };
    return [stepStarted(start, step), stepEnded(start + steps.runs, step)];
  }).flat();
  const timeline = [
    sent(0, FIRST),
    ...commands,
    sent(at.laterSent, LATER),
    given(at.given, LATER),
    replied(at.reply, "DONE"),
    seen(at.result, "desktopOut", { type: "result" }),
    read(at.read, LATER),
  ].toSorted((one, other) => one.at - other.at);

  const answer = answerOf(timeline, at.end);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]).toMatchObject({
    name: 'read after the agent\'s "sleep 6" ended',
    verdict: "failed",
    note: 'the agent started "sleep 6" after its "sleep 6" ended 24.5 s before it read the message',
  });
});

test("a message given while the agent chose no step, read only after the turn ended, fails naming the end", () => {
  const at = { laterSent: 9000, given: 9010, result: 12_000, read: 14_000, end: 60_000 };
  const timeline = [
    sent(0, FIRST),
    sent(at.laterSent, LATER),
    given(at.given, LATER),
    seen(at.result, "desktopOut", { type: "result" }),
    read(at.read, LATER),
  ];

  const answer = answerOf(timeline, at.end);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]?.note).toBe("the turn ended 2.0 s before it read the message");
});

/** The reviewer's sequence: a wait ends at 47.0 s, the reply at 50.0 s, the result 10 ms on, the read 0.3 s on. */
const TURN_END = {
  stepStart: 2000,
  laterSent: 12_000,
  given: 12_010,
  stepEnd: 47_000,
  reply: 50_000,
  end: 90_000,
};
const SHOWN = { resultMs: 10, readMs: 300, pongAfterTurn: 52_000, pongInTurn: 49_000 };

/** A wait that ends, then the reply and the turn's result, with the later message read 0.3 s after the reply. */
function readAtTurnEnd(pong: number): readonly Observation[] {
  const at = TURN_END;
  return [
    sent(0, FIRST),
    stepStarted(at.stepStart),
    sent(at.laterSent, LATER),
    given(at.given, LATER),
    stepEnded(at.stepEnd),
    replied(at.reply, "DONE"),
    seen(at.reply + SHOWN.resultMs, "desktopOut", { type: "result" }),
    read(at.reply + SHOWN.readMs, LATER),
    replied(pong, "PONG"),
  ].toSorted((one, other) => one.at - other.at);
}

test("a message read only as the turn ended, and answered after it, fails however close the read was", () => {
  const answer = answerOf(readAtTurnEnd(SHOWN.pongAfterTurn), TURN_END.end);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]?.note).toBe("the agent replied DONE 0.3 s before it read the message");
});

test("a message the transcript shows read just after the reply passes when its answer was shown within the turn", () => {
  expect(answerOf(readAtTurnEnd(SHOWN.pongInTurn), TURN_END.end).verdict).toBe("passed");
});
