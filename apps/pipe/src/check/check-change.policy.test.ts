import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import { stepEnded, stepStarted } from "./_check-agy-records.ts";
import {
  AT,
  answered,
  answerOf,
  asked,
  BEFORE,
  COMMAND,
  EFFORT,
  FIRST,
  failuresOf,
  LATER,
  MODEL,
  NAMES,
  PICKED,
  RAN_BEFORE,
  readAndAnswered,
  STEP,
  STOP,
  seen,
  shown,
  taskEnded,
  taskFrame,
  taskStarted,
} from "./_check-change-scene.ts";
import { desktopResult } from "./_check-interaction-witness.ts";
import { answeredAgainLines } from "./check-report.policy.ts";

/*
 * A change of model while the agent has work running. This protects that a build that breaks it fails its check, however
 * it breaks: the change refused, its words then in the report; the message after it answered by the model before, while
 * Desktop is told of the new one; the work run a second time; or the work, its end or the agent's word on it lost. And
 * that work which ended before the change asks nothing, so it passes nothing.
 */

const REFUSAL = "Stop that work or let it finish first.";

test("a change that is taken, answered by the model picked, with the work run once and its end told, passes", () => {
  for (const name of NAMES) {
    const answer = answerOf(name);

    expect(failuresOf(answer), name).toEqual([]);
    expect(answer.verdict, name).toBe("passed");
  }
});

test("a refused change fails however soon it came, and the report's line holds the refusal's words", () => {
  for (const name of NAMES) {
    const answer = answerOf(name, {
      change: [
        asked(AT.change, MODEL),
        asked(AT.change, EFFORT),
        answered(AT.change, MODEL, REFUSAL),
        answered(AT.change, EFFORT),
      ],
    });

    expect(answer.verdict, name).toBe("failed");
    expect(failuresOf(answer), name).toEqual([["model change answered", `refused: "${REFUSAL}"`]]);
    const [line] = answeredAgainLines({ folder: "/kept", questions: [answer], isJson: false });
    expect(line, name).toStartWith("FAIL ");
    expect(line, name).toContain(REFUSAL);
  }
});

test("a reply run by the model before fails, whatever model Desktop is told, and so does one shown under it", () => {
  for (const name of NAMES) {
    const old = answerOf(name, { model: readAndAnswered(RAN_BEFORE) });
    expect(old.verdict, name).toBe("failed");
    expect(failuresOf(old)[0]?.[0], name).toBe("the reply after the change");
    expect(failuresOf(old)[0]?.[1], name).toStartWith(`run by ${RAN_BEFORE}, where ${PICKED}`);

    const mislabelled = answerOf(name, { reply: [shown(AT.pong, "PONG", BEFORE)] });
    expect(failuresOf(mislabelled)[0]?.[1], name).toStartWith(`shown to Desktop under ${BEFORE}`);
  }
});

test("a turn's command that the change ran again, or ended before it finished, fails", () => {
  const again = { index: STEP.again, command: COMMAND.command };
  const twice = answerOf("changeMidTurn", {
    again: [stepStarted(AT.pong, again), stepEnded(AT.ended, again)],
  });
  expect(failuresOf(twice)).toEqual([["the turn's command started", "2 times"]]);

  const cut = answerOf("changeMidTurn", {
    finished: [taskFrame(AT.commandEnded, "task_notification", { status: "failed", summary: FIRST.marker })],
  });
  expect(failuresOf(cut)).toEqual([["the turn's command finished, as Desktop is told", "never"]]);
});

test("a turn that the change left with no result, or gave two, fails", () => {
  const none = answerOf("changeMidTurn", { result: [] });
  expect(failuresOf(none)).toEqual([["one result for the turn", "no result named a message"]]);

  const two = answerOf("changeMidTurn", {
    second: [desktopResult(AT.ended, { uuid: LATER.uuid })],
  });
  expect(failuresOf(two)).toEqual([["one result for the turn", "2 results named the messages"]]);
});

test("background work that the change ended, started again, or whose end is never told or spoken of, fails", () => {
  const told = "its end, as Desktop is told";
  for (const name of ["changeBackground", "changeSubagent"] as const) {
    expect(failuresOf(answerOf(name, { ended: [taskEnded(AT.later, "stopped")] })), name).toContainEqual([
      told,
      "stopped, not completed",
    ]);
    expect(failuresOf(answerOf(name, { ended: [], spoken: [] })), name).toEqual([[told, "never"]]);
    expect(failuresOf(answerOf(name, { spoken: [] })), name).toEqual([
      ["its end brought up by the agent", undefined],
    ]);
    expect(failuresOf(answerOf(name, { again: [taskStarted(AT.pong, "task-2")] })), name).toEqual([
      ["the background work started, as Desktop is shown", "2 times"],
    ]);
  }
});

test("a subagent's own words after the work ended are not the agent's word on it", () => {
  const subagents = seen(AT.spoken, "desktopOut", {
    ...shown(AT.spoken, "FINISHED").record,
    ...wireObject([["parent_tool_use_id", "call-1"]]),
  });

  expect(failuresOf(answerOf("changeSubagent", { spoken: [subagents] }))).toEqual([
    ["its end brought up by the agent", undefined],
  ]);
});

test("a stop after the change that is refused, or leaves the command running, fails", () => {
  const refused = answerOf("changeStopTask", {
    stop: [asked(AT.stop, STOP), answered(AT.stop, STOP, REFUSAL)],
  });
  expect(failuresOf(refused)).toEqual([["the task's stop answered", `refused: "${REFUSAL}"`]]);

  const running = answerOf("changeStopTask", {
    gone: [seen(AT.gone, "processes", { command: "sleep 45", running: 1 })],
  });
  expect(failuresOf(running)).toEqual([["the stopped command's processes ended", undefined]]);

  const lost = answerOf("changeStopTask", {
    look: [seen(AT.look, "processes", { command: "sleep 45", running: 0 })],
  });
  expect(lost.verdict).toBe("failed");
});

test("a session that no longer answers after the stop fails", () => {
  const silent = answerOf("changeStopTask", { model: [], reply: [], result: [] });

  expect(failuresOf(silent)).toEqual([["read by the agent", undefined]]);
});

test("an effort change that is refused, or not run at, fails", () => {
  const refused = answerOf("changeStopTask", {
    change: [
      asked(AT.change, MODEL),
      asked(AT.change, EFFORT),
      answered(AT.change, MODEL),
      answered(AT.change, EFFORT, REFUSAL),
    ],
  });
  expect(failuresOf(refused)).toEqual([["effort change answered", `refused: "${REFUSAL}"`]]);

  const other = answerOf("changeStopTask", { model: readAndAnswered("gemini-4-neon-low") });
  expect(failuresOf(other)).toEqual([
    ["the reply after the change", `run by gemini-4-neon-low, where ${PICKED} at high was picked`],
  ]);
});

test("work that ended before the change asks nothing", () => {
  const early = answerOf("changeMidTurn", {
    command: [stepStarted(AT.started, COMMAND), stepEnded(AT.replied, COMMAND)],
  });
  expect(early.verdict).toBe("unanswered");
  expect(early.measures[0]?.note).toBe("the agent's command had ended before the change");

  const gone = answerOf("changeBackground", { ended: [taskEnded(AT.replied, "completed")] });
  expect(gone.verdict).toBe("unanswered");
  expect(gone.measures[0]?.note).toBe("the background work had ended before the change");
});
