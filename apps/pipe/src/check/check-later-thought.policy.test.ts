import { expect, test } from "bun:test";
import { given, readStep, type Step, stepEnded, stepStarted, thought, toldOf } from "./_check-agy-records.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { answerQuestion } from "./check-questions.policy.ts";
import type { QuestionResult } from "./check-result.types.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/*
 * A message sent while the agent waits on its background command can find the agent in a thought, a model step that
 * chooses no call and can last minutes. The agent reads it when that ends. This protects that the length of a thought
 * that ended never fails the question, while the bridge's own faults do: a message it held back after the thought, as
 * until the background command ended, and one the agent got only after another model step, whether that chose a call
 * or none, however soon the read followed. A message given to an agent in no step is still judged from when it was
 * given.
 */

const CHECK: AgentCheck = readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
const FIRST: SentMessage = { label: "the first message", uuid: "u-first", marker: "m-first", reply: "DONE" };
const LATER: SentMessage = { label: "the later message", uuid: "u-later", marker: "m-later", reply: "PONG" };
const BACKGROUND: Step = { index: 2, command: "sleep 45" };
const NEXT: Step = { index: 6, command: "sleep 6" };
const THOUGHT_INDEX = 4;
const NEXT_THOUGHT_INDEX = 5;

/** The run agy 1.6.3 was recorded making: a thought of four minutes, the message given in its first second. */
const AT = {
  backgroundStart: 116_600,
  backgroundEnd: 117_200,
  thoughtStart: 126_000,
  given: 126_900,
  thoughtEnd: 373_900,
  read: 374_100,
  end: 440_000,
};
/** After the thought: a step the agent went on to, or a message given once the agent was in no step. */
const AFTER = {
  givenAt: 375_900,
  nextStart: 376_900,
  soonAfterStart: 377_300,
  nextEnd: 382_900,
  read: 383_100,
};
/** How far past its bound a late read comes. */
const OVER = { ms: 1000 };
const LATE_MS: number = CHECK.bounds.afterStepMs + OVER.ms;
const HELD_MS: number = CHECK.bounds.readAfterUpdateMs + OVER.ms;
const READ_NAME = 'read after the agent\'s "PLANNER_RESPONSE" ended';

function readCheck(check: AgentCheck | undefined): AgentCheck {
  if (check === undefined) {
    throw new Error("the shipped check did not read");
  }
  return check;
}

function sent(at: number, message: SentMessage): Observation {
  return { at, source: "desktopIn", record: { type: "user", uuid: message.uuid } };
}

/** The background command and the thought after it, the message given at `givenAt`, and what came `after`. */
function answerOf(givenAt: number, after: readonly Observation[]): QuestionResult {
  const timeline = [
    sent(0, FIRST),
    stepStarted(AT.backgroundStart, BACKGROUND),
    stepEnded(AT.backgroundEnd, BACKGROUND),
    thought(THOUGHT_INDEX, { startAt: AT.thoughtStart, endAt: AT.thoughtEnd }),
    sent(givenAt, LATER),
    ...given(givenAt, LATER),
    ...after,
  ].toSorted((one, other) => one.at - other.at);
  const run = { first: FIRST, steered: undefined, later: LATER, sendNow: undefined, stopped: undefined };
  return answerQuestion(timeline, {
    check: CHECK,
    run: { ...run, name: "midTurnWaiting", anchorAt: AT.backgroundStart, endAt: AT.end },
  });
}

test("a message given while the agent thinks passes when it is read as the thought ends, however long that was", () => {
  const answer = answerOf(AT.given, [
    readStep(AT.read, { message: LATER, datedAt: AT.read }),
    thought(NEXT_THOUGHT_INDEX, { startAt: AT.read, endAt: AFTER.nextEnd }),
  ]);

  expect(answer.verdict).toBe("passed");
  expect(answer.measures[1]).toMatchObject({ name: READ_NAME, ms: AT.read - AT.thoughtEnd });
});

test("a message held back after the thought ended, when the agent had nothing left to wait for, fails", () => {
  const readAt = AT.thoughtEnd + HELD_MS;

  const answer = answerOf(AT.given, [readStep(readAt, { message: LATER, datedAt: readAt })]);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]).toMatchObject({ name: READ_NAME, ms: HELD_MS });
});

test.each([
  ["word that the background command ended", "SYSTEM_MESSAGE"],
  ["the error agy meets when its thought came back empty", "ERROR_MESSAGE"],
] as const)(
  "%s, recorded between the thought and the read, is no step the agent went on to",
  (_what, type) => {
    const answer = answerOf(AT.given, [
      toldOf(type, { index: NEXT_THOUGHT_INDEX, at: AT.thoughtEnd }),
      readStep(AT.read, { message: LATER, datedAt: AT.read }),
    ]);

    expect(answer.verdict).toBe("passed");
  },
);

test("an agent that took another model step without the message, choosing no call, and then read it, fails", () => {
  const answer = answerOf(AT.given, [
    thought(NEXT_THOUGHT_INDEX, { startAt: AT.thoughtEnd, endAt: AT.thoughtEnd + OVER.ms }),
    readStep(AT.thoughtEnd + OVER.ms, { message: LATER, datedAt: AT.thoughtEnd + OVER.ms }),
  ]);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]?.note).toBe(
    'the agent started "PLANNER_RESPONSE" after its "PLANNER_RESPONSE" ended 1.0 s before it read the message',
  );
});

test("an agent that chose a command without the message, and read it a moment after the command started, fails", () => {
  const answer = answerOf(AT.given, [
    stepStarted(AFTER.nextStart, NEXT),
    readStep(AFTER.soonAfterStart, { message: LATER, datedAt: AFTER.soonAfterStart }),
  ]);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]?.note).toBe(
    'the agent started "sleep 6" after its "PLANNER_RESPONSE" ended 0.4 s before it read the message',
  );
});

test("an agent that ended its thought, then started a command, and read the message only then, fails", () => {
  const answer = answerOf(AT.given, [
    stepStarted(AFTER.nextStart, NEXT),
    stepEnded(AFTER.nextEnd, NEXT),
    readStep(AFTER.read, { message: LATER, datedAt: AFTER.read }),
  ]);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]?.note).toBe(
    'the agent started "sleep 6" after its "PLANNER_RESPONSE" ended 6.2 s before it read the message',
  );
});

test("a message given once the thought had ended is judged from when it was given, whatever date its read has", () => {
  const { givenAt } = AFTER;

  const answer = answerOf(givenAt, [readStep(givenAt + LATE_MS, { message: LATER, datedAt: givenAt })]);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]).toMatchObject({ name: "read after it was given", ms: LATE_MS });
});
