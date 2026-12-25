import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { given, toldOf } from "./_check-agy-records.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { answerQuestion } from "./check-questions.policy.ts";
import type { QuestionResult, ScenarioRun } from "./check-result.types.ts";
import { NOTHING_SENT } from "./check-send.service.ts";
import type { Observation, ObservationSource, SentMessage } from "./check-timeline.types.ts";

/*
 * A message the person sends while the agent thinks is read when the agent's thinking step ends, however long that
 * is, and Desktop is shown it as taken in only then. This protects the person's view of that: a long thought never
 * fails the question, while an echo at the handover (Desktop told the agent has a message it has not read), a late
 * echo, an agent that went on to another step before reading the message, and a read that lags the end of the step
 * all do. Word the agent is given that a background command ended is no step it went on to.
 */

const CHECK: AgentCheck = readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
const FIRST: SentMessage = { label: "the first message", uuid: "u-first", marker: "m-first", reply: "571" };
const LATER: SentMessage = { label: "the later message", uuid: "u-later", marker: "m-later", reply: "PONG" };
/** The run's clock: a whole second, as the agent's `created_at` is. */
const T0 = Date.parse("2026-12-17T13:00:00Z");
const MS_PER_SECOND = 1000;

/** The founder's case: the background command, a long thought, the message given 4 s into it, read when it ends. */
const AT = {
  command: 9800,
  thinkFrom: 14_000,
  laterSent: 18_000,
  given: 18_010,
  lastThought: 77_000,
  read: 77_400,
  echo: 77_600,
  end: 90_000,
};
const STEP = { command: 3, think: 4, read: 5, next: 6 };

function readCheck(check: AgentCheck | undefined): AgentCheck {
  if (check === undefined) {
    throw new Error("the shipped check did not read");
  }
  return check;
}

function seen(at: number, source: ObservationSource, record: JsonRecord): Observation {
  return { at: T0 + at, source, record };
}

function createdAt(at: number): string {
  return new Date(T0 + Math.floor(at / MS_PER_SECOND) * MS_PER_SECOND).toISOString();
}

function step(
  at: number,
  input: { readonly index: number; readonly type: string; readonly startedAt: number },
): Observation {
  return seen(
    at,
    "transcript",
    wireObject([
      ["step_index", input.index],
      ["source", "MODEL"],
      ["type", input.type],
      ["created_at", createdAt(input.startedAt)],
    ]),
  );
}

/** The transcript's read of the later message: its own step, dated when it was given, as the agent dates one. */
function read(at: number, index: number = STEP.read): Observation {
  return seen(
    at,
    "transcript",
    wireObject([
      ["step_index", index],
      ["source", "SYSTEM_SDK"],
      ["type", "USER_INPUT"],
      ["created_at", createdAt(AT.given)],
      ["content", `<USER_REQUEST>\nSeatd check ${LATER.marker}.\n</USER_REQUEST>`],
    ]),
  );
}

function echo(at: number): Observation {
  return seen(at, "desktopOut", { type: "user", uuid: LATER.uuid, isReplay: true });
}

/** Everything up to the handover: the first message, its background command and the thought that follows. */
function handedOver(): readonly Observation[] {
  return [
    seen(0, "desktopIn", { type: "user", uuid: FIRST.uuid }),
    step(AT.command + 1, { index: STEP.command, type: "GENERIC", startedAt: AT.command }),
    seen(AT.laterSent, "desktopIn", { type: "user", uuid: LATER.uuid }),
    ...given(T0 + AT.given, LATER),
  ];
}

/** The thought goes on until `end`, when its step is written. */
function thoughtUntil(end: number): Observation {
  return step(end, { index: STEP.think, type: "PLANNER_RESPONSE", startedAt: AT.thinkFrom });
}

function answerOf(timeline: readonly Observation[]): QuestionResult {
  const run: ScenarioRun = {
    ...NOTHING_SENT,
    name: "midTurnThinking",
    first: FIRST,
    later: LATER,
    anchorAt: T0 + AT.thinkFrom,
    endAt: T0 + AT.end,
  };
  const sorted = timeline.toSorted((one, other) => one.at - other.at);
  return answerQuestion(sorted, { check: CHECK, run });
}

function verdicts(answer: QuestionResult): readonly (readonly [string, string])[] {
  return answer.measures.map((measure) => [measure.name, measure.verdict] as const);
}

test("the read must follow the agent's step, and the echo the read, each within its bound", () => {
  const reading = [...handedOver(), thoughtUntil(AT.lastThought), read(AT.read)];
  const answer = answerOf([...reading, echo(AT.echo)]);

  expect(answer.verdict).toBe("passed");
  expect(answer.measures.map((measure) => [measure.name, measure.ms, measure.isInformation])).toEqual([
    ["given to the agent", AT.given - AT.laterSent, false],
    ["read at the agent's next step", AT.read - AT.given, false],
    ["read after the agent's step ended", AT.read - AT.lastThought, false],
    ["shown to Desktop at the read", AT.echo - AT.read, false],
    ["read by the agent, behind its PLANNER_RESPONSE step of 63.4 s", AT.read - AT.laterSent, true],
  ]);

  const early = answerOf([...reading, echo(AT.given)]);
  expect(early.verdict).toBe("failed");
  expect(early.measures[3]).toMatchObject({
    name: "shown to Desktop at the read",
    verdict: "failed",
    note: "Desktop was shown the message as taken in 59.4 s before the agent read it",
  });
  const late = AT.read + CHECK.bounds.echoMs + MS_PER_SECOND;
  expect(verdicts(answerOf([...reading, echo(late)]))[3]).toEqual(["shown to Desktop at the read", "failed"]);

  const lateRead = AT.lastThought + CHECK.bounds.readAfterUpdateMs + MS_PER_SECOND;
  const slow = answerOf([...handedOver(), thoughtUntil(AT.lastThought), read(lateRead), echo(lateRead)]);
  expect(verdicts(slow)).toEqual([
    ["given to the agent", "passed"],
    ["read at the agent's next step", "passed"],
    ["read after the agent's step ended", "failed"],
    ["shown to Desktop at the read", "passed"],
    ["read by the agent, behind its PLANNER_RESPONSE step of 69.0 s", "passed"],
  ]);
});

test("an agent that went on to a step it started after the handover, and read the message only then, fails", () => {
  const nextStart = AT.lastThought + MS_PER_SECOND;
  const answer = answerOf([
    ...handedOver(),
    thoughtUntil(AT.lastThought),
    step(nextStart + 1, { index: STEP.read, type: "GENERIC", startedAt: nextStart }),
    read(nextStart + MS_PER_SECOND, STEP.next),
    echo(nextStart + MS_PER_SECOND),
  ]);

  expect(answer.verdict).toBe("failed");
  expect(answer.measures[1]).toMatchObject({
    name: "read at the agent's next step",
    verdict: "failed",
    note: "the agent started a GENERIC step 60.0 s after the message was given, before it read it",
  });
});

/** The agent's record that a background command ended, written with all else that waited for its step to end. */
const WORD: Observation = toldOf("SYSTEM_MESSAGE", { index: STEP.read, at: T0 + AT.read - 1 });

test("what the agent is told as its step ends is neither a step it went on to nor a read", () => {
  const notified = [...handedOver(), thoughtUntil(AT.lastThought), WORD];
  const answer = answerOf([...notified, read(AT.read, STEP.next), echo(AT.echo)]);
  expect(answer.verdict).toBe("passed");
  expect(answer.measures.at(-1)?.name).toBe("read by the agent, behind its PLANNER_RESPONSE step of 63.4 s");

  const missing = answerOf(notified);
  expect(missing.verdict).toBe("failed");
  expect(verdicts(missing)[2]).toEqual(["read after the agent's step ended", "failed"]);
  const answered = AT.read + MS_PER_SECOND;
  const overtaken = answerOf([
    ...notified,
    step(answered, { index: STEP.next, type: "PLANNER_RESPONSE", startedAt: AT.read }),
    read(answered + 1, STEP.next + 1),
    echo(answered + 1),
  ]);
  expect(overtaken.verdict).toBe("failed");
  expect(overtaken.measures[1]?.note).toBe(
    "the agent started a PLANNER_RESPONSE step 59.0 s after the message was given, before it read it",
  );

  // The error the agent meets when its thought came back empty.
  const failure = toldOf("ERROR_MESSAGE", { index: STEP.read, at: T0 + AT.lastThought });
  const thoughtEmpty = [...handedOver(), thoughtUntil(AT.lastThought), failure];
  expect(answerOf([...thoughtEmpty, read(AT.read, STEP.next), echo(AT.echo)]).verdict).toBe("passed");
});
