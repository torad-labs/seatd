import { expect, test } from "bun:test";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { given, type Step, stepEnded, stepStarted } from "./_check-agy-records.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { answerQuestion } from "./check-questions.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";
import { NOTHING_SENT } from "./check-send.service.ts";
import type { Observation, ObservationSource, SentMessage } from "./check-timeline.types.ts";

/*
 * A message sent mid-turn is the agent's to read when the step it is in ends, as every agent reads one. This
 * protects that a long command of the agent's own never fails the check: the read is judged from the end of that
 * step, the time from the send is shown for information and never judged, and a read that does not follow the
 * step's end within its bound still fails, as does one that comes only after the agent went on without it: to its
 * next step, its reply, or the turn's end (issue 174's symptom). A step in which the agent only thinks has tests of
 * its own (`check-later-thought.policy.test.ts`).
 */

const CHECK: AgentCheck = readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
const FIRST: SentMessage = { label: "the first message", uuid: "u-first", marker: "m-first", reply: "DONE" };
const LATER: SentMessage = { label: "the later message", uuid: "u-later", marker: "m-later", reply: "PONG" };
const SLEEP: Step = { index: 2, command: "sleep 45" };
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

function read(at: number, message: SentMessage): Observation {
  return seen(at, "transcript", { type: "USER_INPUT", content: `Seatd check ${message.marker}.` });
}

function replied(at: number, word: string): Observation {
  return seen(at, "desktopOut", { type: "assistant", message: { content: [{ type: "text", text: word }] } });
}

function backgroundRun(endAt: number): ScenarioRun {
  return {
    ...NOTHING_SENT,
    name: "midTurnBackground",
    first: FIRST,
    later: LATER,
    anchorAt: 0,
    endAt,
  };
}

function answerOf(timeline: readonly Observation[], endAt: number): ReturnType<typeof answerQuestion> {
  return answerQuestion(timeline, { check: CHECK, run: backgroundRun(endAt) });
}

test("a background command that still runs is no step the agent is in: the read is judged from the step after it", () => {
  const wait: Step = { index: 4, command: "sleep 6" };
  const at = {
    start: 2000,
    back: 2500,
    wait: 5000,
    laterSent: 12_000,
    waitEnd: 13_000,
    read: 13_200,
    end: 70_000,
  };
  const timeline = [
    sent(0, FIRST),
    stepStarted(at.start, SLEEP),
    stepEnded(at.back, SLEEP),
    stepStarted(at.wait, wait),
    sent(at.laterSent, LATER),
    ...given(at.laterSent, LATER),
    stepEnded(at.waitEnd, wait),
    read(at.read, LATER),
  ];

  const answer = answerOf(timeline, at.end);

  expect(answer.verdict).toBe("passed");
  expect(answer.measures[1]).toMatchObject({
    name: 'read after the agent\'s "sleep 6" ended',
    ms: at.read - at.waitEnd,
  });
});

test("the read deadline is relative to the end of the step, not the time the message waited", () => {
  const at = {
    stepStart: 2000,
    shortEnd: 4000,
    laterSent: 12_000,
    given: 12_010,
    stepEnd: 47_000,
    read: 52_400,
    end: 70_000,
  };
  const waiting = [sent(at.laterSent, LATER), ...given(at.given, LATER), stepEnded(at.stepEnd, SLEEP)];
  const timeline = [sent(0, FIRST), stepStarted(at.stepStart, SLEEP), ...waiting];
  const answer = answerOf([...timeline, read(at.read, LATER)], at.end);

  expect(answer.verdict).toBe("passed");
  expect(
    answer.measures.map((measure) => [measure.name, measure.ms, measure.boundMs, measure.isInformation]),
  ).toEqual([
    ["given to the agent", at.given - at.laterSent, CHECK.bounds.givenMs, false],
    ['read after the agent\'s "sleep 45" ended', at.read - at.stepEnd, CHECK.bounds.afterStepMs, false],
    ["read by the agent", at.read - at.laterSent, undefined, true],
  ]);

  const afterStepMs = CHECK.bounds.afterStepMs + OVER.ms;
  const lateAt = at.stepEnd + afterStepMs;
  const late = answerOf([...timeline, read(lateAt, LATER)], lateAt + OVER.ms);
  expect(late.verdict).toBe("failed");
  expect(late.measures[1]).toMatchObject({ ms: afterStepMs, verdict: "failed" });

  // A short command started with the long one has the later record, and is not what the message waits behind.
  const short: Step = { index: 3, command: "sleep 2" };
  const together = [stepStarted(at.stepStart, SLEEP, short), stepEnded(at.shortEnd, short)];
  const beside = answerOf([sent(0, FIRST), ...together, ...waiting, read(at.read, LATER)], at.end);
  expect(beside.verdict).toBe("passed");
  expect(beside.measures[1]).toMatchObject({ ms: at.read - at.stepEnd });
});

test("a message given while the agent was in no step is due within its bound from then, and before the turn ends", () => {
  const at = { laterSent: 9000, given: 9010, result: 12_000, readAfterResult: 14_000, end: 120_000 };
  const timeline = [sent(0, FIRST), sent(at.laterSent, LATER), ...given(at.given, LATER)];

  const afterGivenMs = CHECK.bounds.afterStepMs + OVER.ms;
  const late = answerOf([...timeline, read(at.given + afterGivenMs, LATER)], at.end);
  expect(late.verdict).toBe("failed");
  expect(late.measures[1]).toMatchObject({ name: "read after it was given", ms: afterGivenMs });

  const turnEnd = seen(at.result, "desktopOut", { type: "result" });
  const overtaken = answerOf([...timeline, turnEnd, read(at.readAfterResult, LATER)], at.end);
  expect(overtaken.verdict).toBe("failed");
  expect(overtaken.measures[1]?.note).toBe("the turn ended 2.0 s before it read the message");
});

test("a message given at once but read only after the agent's next steps, its reply and the turn's end fails", () => {
  const steps = { first: 1000, every: 8000, runs: 6000, count: 5 };
  const at = { laterSent: 9000, given: 9010, reply: 41_000, result: 41_100, read: 41_500, end: 90_000 };
  const commands = Array.from({ length: steps.count }, (_unused, index) => {
    const start = steps.first + index * steps.every;
    const step: Step = { index: 2 + index * 2, command: "sleep 6" };
    return [stepStarted(start, step), stepEnded(start + steps.runs, step)];
  }).flat();
  const timeline = [
    sent(0, FIRST),
    ...commands,
    sent(at.laterSent, LATER),
    ...given(at.given, LATER),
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
    stepStarted(at.stepStart, SLEEP),
    sent(at.laterSent, LATER),
    ...given(at.given, LATER),
    stepEnded(at.stepEnd, SLEEP),
    replied(at.reply, "DONE"),
    seen(at.reply + SHOWN.resultMs, "desktopOut", { type: "result" }),
    read(at.reply + SHOWN.readMs, LATER),
    replied(pong, "PONG"),
  ].toSorted((one, other) => one.at - other.at);
}

test("a reply shown before the turn ends can establish the read, but one after the turn cannot", () => {
  const answer = answerOf(readAtTurnEnd(SHOWN.pongAfterTurn), TURN_END.end);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]?.note).toBe("the agent replied DONE 0.3 s before it read the message");
  expect(answerOf(readAtTurnEnd(SHOWN.pongInTurn), TURN_END.end).verdict).toBe("passed");
});
