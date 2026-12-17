import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };
import { answerQuestion } from "./check-questions.policy.ts";
import type { QuestionResult, ScenarioRun } from "./check-result.types.ts";
import type { Observation, ObservationSource, SentMessage } from "./check-timeline.types.ts";

/*
 * Stop while the agent holds two messages it has not read. This protects what the person sees come of them: each one's
 * command run once, each shown once, and one result for both, not an error, after the agent's answer was shown. A
 * message run twice or never, shown twice, or answered twice or with nothing shown fails; a Stop the agent had read them
 * before asks nothing. The same of one message held as the agent ends and is started again.
 */

const CHECK: AgentCheck = readCheck(readAgentChecks({ builtIn, profiles: undefined }).checks.antigravity);
const FIRST: SentMessage = { label: "the first message", uuid: "u-first", marker: "m-first", reply: "571" };
const ONE: SentMessage = { label: "the first held message", uuid: "u-one", marker: "m-one", reply: "ACTED" };
const TWO: SentMessage = { label: "the second held message", uuid: "u-two", marker: "m-two", reply: "ACTED" };
/** The one message held as the agent ends, as the check names it. */
const HELD: SentMessage = { ...ONE, label: "the held message" };
const AT = {
  anchor: 6000,
  oneSent: 10_000,
  twoSent: 10_010,
  readEarly: 11_500,
  stop: 12_000,
  stopped: 12_100,
  read: 15_000,
  oneShown: 15_010,
  twoShown: 15_020,
  oneRan: 17_000,
  twoRan: 19_000,
  answered: 20_500,
  result: 21_000,
  late: 45_000,
  end: 60_000,
} as const;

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

function stop(at: number): Observation {
  const request = wireObject([
    ["type", "control_request"],
    ["request_id", "r-stop"],
    ["request", { subtype: "interrupt" }],
  ]);
  return seen(at, "desktopIn", request);
}

function read(at: number, message: SentMessage): Observation {
  return seen(at, "transcript", { type: "USER_INPUT", content: `Seatd check ${message.marker}.` });
}

function command(at: number, message: SentMessage): Observation {
  const update = { sessionUpdate: "tool_call", toolCallId: `t-${at}`, title: `echo ${message.marker}` };
  return seen(at, "fromAgent", { method: "session/update", params: { update } });
}

function echo(at: number, message: SentMessage): Observation {
  return seen(at, "desktopOut", { type: "user", isReplay: true, uuid: message.uuid });
}

/** The agent's answer as Desktop is shown it, streamed before the turn's result. */
function answerShown(at: number, text: string): Observation {
  return seen(at, "desktopOut", { type: "assistant", message: { content: [{ type: "text", text }] } });
}

interface Answered {
  readonly uuid: string;
  readonly isError?: boolean;
}

/** A turn's result, which carries no text of its own, as the translator writes it. */
function result(at: number, fields: Answered): Observation {
  const record = wireObject([
    ["type", "result"],
    ["user_message_uuid", fields.uuid],
    ["is_error", fields.isError ?? false],
    ["result", ""],
  ]);
  return seen(at, "desktopOut", record);
}

/** Both held, Stop, then both read in one prompt, each run and shown once, and one result. */
function clean(): Observation[] {
  return [
    sent(0, FIRST),
    sent(AT.oneSent, ONE),
    sent(AT.twoSent, TWO),
    stop(AT.stop),
    result(AT.stopped, { uuid: FIRST.uuid, isError: true }),
    read(AT.read, ONE),
    echo(AT.oneShown, ONE),
    echo(AT.twoShown, TWO),
    command(AT.oneRan, ONE),
    command(AT.twoRan, TWO),
    answerShown(AT.answered, "ACTED\nACTED"),
    result(AT.result, { uuid: ONE.uuid }),
  ];
}

/** The question asked of `timeline`: Stop with two messages held, or, with `isExit`, the agent ending with one. */
function answerOf(timeline: readonly Observation[], isExit = false): QuestionResult {
  let held: Pick<ScenarioRun, "name" | "steered" | "later"> = {
    name: "heldAtStop",
    steered: ONE,
    later: TWO,
  };
  if (isExit) {
    held = { name: "exitHolding", steered: HELD, later: undefined };
  }
  const run: ScenarioRun = {
    ...held,
    first: FIRST,
    sendNow: undefined,
    anchorAt: AT.anchor,
    endAt: AT.end,
    stopped: undefined,
  };
  return answerQuestion(
    timeline.toSorted((one, other) => one.at - other.at),
    { check: CHECK, run },
  );
}

function failures(answer: QuestionResult): readonly (readonly [string, string | undefined])[] {
  return answer.measures
    .filter((measure) => measure.verdict === "failed")
    .map((measure) => [measure.name, measure.note] as const);
}

test("two held messages each run once and shown once, with one result naming the first, pass", () => {
  const answer = answerOf(clean());

  expect(answer.id).toBe("held-at-stop");
  expect(answer.verdict).toBe("passed");
  expect(answer.measures.map((measure) => [measure.name, measure.note])).toEqual([
    ["the first held message's command started", "once"],
    ["the first held message shown to Desktop as taken in", "once"],
    ["the second held message's command started", "once"],
    ["the second held message shown to Desktop as taken in", "once"],
    ["one result for the held messages", "naming the first, with its reply"],
  ]);
});

test("a held message the agent read and never ran fails, as one it ran twice does", () => {
  const skipped = clean().filter(
    (one) => !(one.source === "fromAgent" && JSON.stringify(one.record).includes("m-two")),
  );
  const doubled = [...clean(), command(AT.late, ONE)];

  expect(failures(answerOf(skipped))).toEqual([["the second held message's command started", "never"]]);
  expect(failures(answerOf(doubled))).toEqual([["the first held message's command started", "2 times"]]);
});

test("a held message shown twice fails", () => {
  const answer = answerOf([...clean(), echo(AT.late, TWO)]);

  expect(failures(answer)).toEqual([["the second held message shown to Desktop as taken in", "2 times"]]);
});

test("the held messages answered twice, with nothing shown, as an error or under the second fail", () => {
  const withResult = (fields: Answered): Observation[] =>
    clean().map((one) => {
      if (one.record.user_message_uuid === ONE.uuid) {
        return result(one.at, fields);
      }
      return one;
    });
  const twice = [...clean(), result(AT.late, { uuid: TWO.uuid })];
  const unshown = clean().filter((one) => one.record.type !== "assistant");

  const name = "one result for the held messages";
  expect(failures(answerOf(twice))).toEqual([[name, "2 results named the held messages"]]);
  expect(failures(answerOf(unshown))).toEqual([[name, "Desktop was shown no answer before it"]]);
  expect(failures(answerOf(withResult({ uuid: ONE.uuid, isError: true })))).toEqual([
    [name, "the result was an error"],
  ]);
  expect(failures(answerOf(withResult({ uuid: TWO.uuid })))).toEqual([
    [name, "the result named the second held message, not the first"],
  ]);
});

test("a Stop that came after the agent read a held message asks nothing", () => {
  const answer = answerOf([...clean(), read(AT.readEarly, TWO)]);

  expect(answer.verdict).toBe("unanswered");
  expect(answer.measures.map((measure) => measure.note)).toEqual([
    "the agent read a held message before the Stop, so nothing was held at it",
  ]);
});

/** The agent started again by the translator after the one holding the message ended. */
function restarted(at: number): Observation {
  return seen(at, "toAgent", { jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
}

/** One held as the agent ends, given to the agent started again, read, run and shown once, and one result. */
function cleanExit(): Observation[] {
  return [
    sent(0, FIRST),
    sent(AT.oneSent, HELD),
    result(AT.stopped, { uuid: FIRST.uuid, isError: true }),
    restarted(AT.stopped + 1),
    read(AT.read, HELD),
    echo(AT.oneShown, HELD),
    command(AT.oneRan, HELD),
    answerShown(AT.answered, "ACTED"),
    result(AT.result, { uuid: HELD.uuid }),
  ];
}

test("a message held as the agent ends, run once and shown once by the agent started again, with one result, passes", () => {
  const answer = answerOf(cleanExit(), true);

  expect(answer.id).toBe("exit-holding");
  expect(answer.verdict).toBe("passed");
  expect(answer.measures.map((measure) => [measure.name, measure.note])).toEqual([
    ["the held message's command started", "once"],
    ["the held message shown to Desktop as taken in", "once"],
    ["one result for the held message", "naming it, with its reply"],
  ]);
});

test("a message held as the agent ends that runs twice, or gets no result, fails", () => {
  const doubled = [...cleanExit(), command(AT.late, HELD)];
  const unanswered = cleanExit().filter((one) => one.record.user_message_uuid !== HELD.uuid);

  expect(failures(answerOf(doubled, true))).toEqual([["the held message's command started", "2 times"]]);
  expect(failures(answerOf(unanswered, true))).toEqual([
    ["one result for the held message", "no result named a held message"],
  ]);
});

test("an agent that read the held message before it ended, or was never started again, asks nothing", () => {
  const readFirst = answerOf([...cleanExit(), read(AT.readEarly, HELD)], true);
  const never = answerOf(
    cleanExit().filter((one) => one.source !== "toAgent"),
    true,
  );

  expect([readFirst.verdict, never.verdict]).toEqual(["unanswered", "unanswered"]);
  expect([...readFirst.measures, ...never.measures].map((measure) => measure.note)).toEqual([
    "the agent read the held message before it ended, so nothing was held",
    "the agent was never started again",
  ]);
});
