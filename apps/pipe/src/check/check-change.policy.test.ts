import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import { given, stepEnded, stepStarted } from "./_check-agy-records.ts";
import {
  answered,
  asked,
  BEFORE,
  carded,
  FIRST,
  failuresOf,
  LATER,
  looked,
  namesOf,
  notesOf,
  PICKED,
  readAndAnswered,
  STEP,
  seen,
  shown,
  taskEnded,
  taskFrame,
  taskStarted,
} from "./_check-change-frames.ts";
import { answerOf, MADE, OWN_TURNS } from "./_check-change-scene.ts";
import {
  AT,
  COMMAND,
  EFFORT,
  ENDLESS,
  MODEL,
  RAN_BEFORE,
  RAN_PICKED,
  STOP,
  timesOf,
} from "./_check-change-times.ts";
import { desktopResult } from "./_check-interaction-witness.ts";
import { answeredAgainLines } from "./check-report.policy.ts";

/*
 * A change of model while the agent has work running: it waits for that work, and the message sent after it is held
 * until it is made. This protects that a build that breaks it fails its check, however it breaks: the change refused,
 * its words then in the report; made before the work ended, or long after; the held message given to the agent before
 * the change was answered; that message answered by the model before, while Desktop is told of the new one, or by the
 * model picked after the person kept the one in force; the work run a second time; the next message's result lost,
 * doubled or an error; or the work, its end or the agent's word on it lost. A message sent into the turn of the change
 * may have a turn of its own or be answered in the first message's, and one with neither fails; that change may be
 * answered before the reply to the first message is shown, never before the turn's command ended. And that work which
 * had not started at the change, or had ended by then, asks nothing, so it passes nothing. What the person's choice on
 * a held message's card is held to beside that is in `check-change-counts.policy.test.ts`.
 */

const REFUSAL = "Stop that work or let it finish first.";
const WAIT = "changeEndlessWait";
const IN_BACKGROUND = ["changeBackground", "changeSubagent"] as const;

test("a change that waits for the work, is made at its end, and whose held message is answered as chosen, passes", () => {
  for (const name of [...MADE, "changeEndlessKeep", WAIT] as const) {
    const answer = answerOf(name);

    expect(failuresOf(answer), name).toEqual([]);
    expect(answer.verdict, name).toBe("passed");
  }
  expect(answerOf("changeMidTurn", OWN_TURNS).verdict).toBe("passed");
  // Its card names the model as the picker shows it: one that names it by its picker value is not the change's.
  const byValue = carded(AT.card, { id: "c", changes: [`model ${PICKED}`], held: 0, isWaiting: false });
  const failed = namesOf(answerOf("changeMidTurn", { card: [byValue], stays: [] }));
  expect(failed).toContain("the change shown as waiting");
});

test("a refused change fails however soon it came, and the report's line holds the refusal's words", () => {
  for (const name of MADE) {
    const made = [answered(AT.change, MODEL, REFUSAL), answered(timesOf(name).made, EFFORT)];
    const answer = answerOf(name, { made });

    expect(answer.verdict, name).toBe("failed");
    expect(failuresOf(answer), name).toContainEqual(["model change answered", `refused: "${REFUSAL}"`]);
    const [line] = answeredAgainLines({ folder: "/kept", questions: [answer], isJson: false });
    expect(line, name).toStartWith("FAIL ");
    expect(line, name).toContain(REFUSAL);
  }
});

test("a reply run by another model than the person chose fails, whatever Desktop is told, or shown under one", () => {
  for (const name of MADE) {
    const old = answerOf(name, { model: readAndAnswered(timesOf(name), RAN_BEFORE) });
    expect(old.verdict, name).toBe("failed");
    expect(failuresOf(old)[0]?.[0], name).toBe("the reply after the change");
    expect(failuresOf(old)[0]?.[1], name).toStartWith(`run by ${RAN_BEFORE}, where ${PICKED}`);

    const mislabelled = answerOf(name, { reply: [shown(timesOf(name).pong, "PONG", BEFORE)] });
    expect(failuresOf(mislabelled)[0]?.[1], name).toStartWith(`shown to Desktop under ${BEFORE}`);
  }
  const kept = "changeEndlessKeep";
  const picked = answerOf(kept, { model: readAndAnswered(timesOf(kept), RAN_PICKED) });
  expect(failuresOf(picked)).toEqual([
    ["the reply after the change", `run by ${RAN_PICKED}, where ${BEFORE} at high was kept`],
  ]);
});

test("a turn's command that the change ran again, or ended before it finished, fails", () => {
  const again = { index: STEP.again, command: COMMAND.command };
  const twice = answerOf("changeMidTurn", {
    again: [stepStarted(timesOf("changeMidTurn").pong, again), stepEnded(AT.ended, again)],
  });
  expect(failuresOf(twice)).toEqual([["the turn's command started", "2 times"]]);

  const cut = answerOf("changeMidTurn", {
    finished: [taskFrame(AT.commandEnded, "task_notification", { status: "failed", summary: FIRST.marker })],
  });
  expect(failuresOf(cut)).toEqual([["the turn's command finished, as Desktop is told", "never"]]);
});

test("a turn the change left with no result, or gave two, or a message sent into it never answered, fails", () => {
  const unnamed = "no result named a message";
  const later = "one result for the later message";
  const none = answerOf("changeMidTurn", { result: [] });
  expect(failuresOf(none)).toEqual([
    ["one result for the first message", unnamed],
    [later, unnamed],
  ]);

  const silent = answerOf("changeMidTurn", { reply: [] });
  expect(failuresOf(silent)).toEqual([[later, unnamed]]);

  const two = answerOf("changeMidTurn", { second: [desktopResult(AT.ended, { uuid: FIRST.uuid })] });
  expect(failuresOf(two)).toEqual([["one result for the turn", "2 results named the messages"]]);
});

test("background work that the change ended, started again, or whose end is never told or spoken of, fails", () => {
  const told = "its end, as Desktop is told";
  for (const name of IN_BACKGROUND) {
    expect(failuresOf(answerOf(name, { ended: [taskEnded(AT.later, "stopped")] })), name).toContainEqual([
      told,
      "stopped, not completed",
    ]);
    expect(failuresOf(answerOf(name, { ended: [], spoken: [], woke: [] })), name).toEqual([
      ["model change answered", "answered, with that work never seen to end"],
      [told, "never"],
    ]);
    expect(failuresOf(answerOf(name, { spoken: [] })), name).toEqual([
      ["its end brought up by the agent", undefined],
    ]);
    const again = [taskStarted(timesOf(name).pong, "task-2")];
    expect(failuresOf(answerOf(name, { again })), name).toEqual([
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

test("a stop after the change that is refused, or a stop or Switch now that leaves the command running, fails", () => {
  const refused = answerOf("changeStopTask", {
    stop: [asked(AT.stop, STOP), answered(AT.stop, STOP, REFUSAL)],
  });
  expect(failuresOf(refused)).toEqual([["the task's stop answered", `refused: "${REFUSAL}"`]]);

  const running = answerOf("changeStopTask", {
    gone: [looked(AT.stopGone, 1)],
    lookAgain: [looked(timesOf("changeStopTask").looked, 1)],
  });
  expect(failuresOf(running)).toEqual([
    ["the stopped command's processes ended", undefined],
    ["the stopped command after the next message", "1 running it again"],
  ]);

  expect(answerOf("changeStopTask", { look: [looked(AT.stopLook, 0)] }).verdict).toBe("failed");

  const switched = "changeEndlessNow";
  const left = answerOf(switched, {
    gone: [looked(AT.gone, 1, ENDLESS)],
    lookAgain: [looked(timesOf(switched).looked, 1, ENDLESS)],
  });
  expect(failuresOf(left)).toEqual([["the command's processes ended", undefined]]);
});

test("a session that no longer answers after the stop fails", () => {
  const silent = answerOf("changeStopTask", { model: [], reply: [], result: [] });

  expect(failuresOf(silent)).toEqual([
    ["read after it was given", undefined],
    ["the agent's reads of the later message", "never"],
    ["one result for the next message", "no result named a message"],
  ]);
});

test("the message after the change left with no result, given two, or an error for one, fails", () => {
  const named = "one result for the next message";
  for (const name of MADE.filter((one) => one !== "changeMidTurn")) {
    expect(failuresOf(answerOf(name, { result: [] })), name).toEqual([[named, "no result named a message"]]);

    const twice = answerOf(name, { second: [desktopResult(AT.endedLast, { uuid: LATER.uuid })] });
    expect(failuresOf(twice), name).toEqual([[named, "2 results named the messages"]]);

    const result = [desktopResult(timesOf(name).pong, { uuid: LATER.uuid, isError: true })];
    expect(failuresOf(answerOf(name, { result })), name).toEqual([
      [named, "the result was an error"],
      ["turns that ended in an error", '""'],
    ]);
  }
});

test("a held message given before the change is answered fails, and so does a change made too soon or too late", () => {
  const made = "model change answered";
  for (const name of IN_BACKGROUND) {
    const early = answerOf(name, { given: given(AT.heldCard, LATER) });
    expect(failuresOf(early), name).toContainEqual([
      "held until the change was answered",
      "given to the agent 44.0 s before the change was answered",
    ]);

    const soon = answerOf(name, { made: [answered(AT.cut, MODEL)] });
    expect(failuresOf(soon), name).toContainEqual([
      made,
      "answered 30.0 s before the work it waits behind had ended",
    ]);

    const late = answerOf(name, { made: [answered(AT.endedLast, MODEL)] });
    expect(namesOf(late), name).toContain(made);
  }
  const midTurn = answerOf("changeMidTurn", { given: given(AT.heldCard, LATER) });
  expect(namesOf(midTurn)).toContain("held until the change was answered");

  const running = answerOf("changeMidTurn", { made: [answered(AT.gone, MODEL)] });
  expect(failuresOf(running)).toContainEqual([
    made,
    "answered 2.1 s before the work it waits behind had ended",
  ]);
  expect(namesOf(answerOf("changeMidTurn", { made: [answered(AT.cut, MODEL)] }))).toContain(made);
});

test("a command that runs again after the change fails, in the background or in a turn", () => {
  const rerun = [["its command run again after the change", "1 more started"]] as const;
  for (const name of IN_BACKGROUND) {
    const again = { index: STEP.again, command: `sleep 45 && echo ${FIRST.marker}` };
    const started = [stepStarted(timesOf(name).pong, again)];
    expect(failuresOf(answerOf(name, { again: started })), name).toEqual([...rerun]);
  }
  for (const [name, command] of [
    ["changeStopTask", "sleep 45"],
    ["changeEndlessNow", ENDLESS],
  ] as const) {
    const started = [stepStarted(timesOf(name).pong, { index: STEP.again, command })];
    expect(failuresOf(answerOf(name, { again: started })), name).toEqual([...rerun]);
  }
});

test("a reply whose model the transcript does not name does not pass, and one named only alike fails", () => {
  for (const name of MADE) {
    const renamed = readAndAnswered(timesOf(name), PICKED).map((one) => {
      const { model, ...record } = one.record;
      return { ...one, record: { ...record, ...wireObject([["model_name", model]]) } };
    });
    const answer = answerOf(name, { model: renamed });

    expect(answer.verdict, name).toBe("unanswered");
    expect(notesOf(answer), name).toContain("agy's transcript names no model for it (field `model`)");

    const alike = readAndAnswered(timesOf(name), "gemini-4-neon-lite-high");
    const [failure] = failuresOf(answerOf(name, { model: alike }));
    expect(failure?.[1], name).toStartWith("run by gemini-4-neon-lite-high, where ");
  }
});

test("an effort change that is refused, or not run at, fails", () => {
  const at = timesOf("changeStopTask");
  const refused = answerOf("changeStopTask", {
    made: [answered(at.made, MODEL), answered(AT.change, EFFORT, REFUSAL)],
  });
  expect(failuresOf(refused)).toEqual([["effort change answered", `refused: "${REFUSAL}"`]]);

  const other = answerOf("changeStopTask", { model: readAndAnswered(at, "gemini-4-neon-low") });
  expect(failuresOf(other)).toEqual([
    ["the reply after the change", `run by gemini-4-neon-low, where ${PICKED} at high was picked`],
  ]);
});

test("work that had not started at the change, or had ended by then, or a hold cut short, asks nothing", () => {
  const notYet = answerOf("changeMidTurn", {
    command: [stepStarted(AT.card, COMMAND), stepEnded(AT.commandEnded, COMMAND)],
  });
  expect(notYet.verdict).toBe("unanswered");
  expect(notesOf(notYet)).toContain("the agent's command had not started before the change");

  const early = answerOf("changeMidTurn", {
    command: [stepStarted(AT.started, COMMAND), stepEnded(AT.replied, COMMAND)],
    made: [answered(AT.change, MODEL)],
  });
  expect(early.verdict).toBe("unanswered");
  expect(notesOf(early)).toContain("the agent's command had ended before the change");

  const gone = answerOf("changeBackground", {
    ended: [taskEnded(AT.replied, "completed")],
    made: [answered(AT.change, MODEL)],
  });
  expect(gone.verdict).toBe("unanswered");
  expect(notesOf(gone)).toContain("the background work had ended before the change");

  const short = answerOf(WAIT, { hold: [looked(AT.cut, 1, ENDLESS)] });
  expect(short.verdict).toBe("unanswered");
  expect(notesOf(short).join("; ")).toContain(" after the Wait, not 60.0 s");
});
