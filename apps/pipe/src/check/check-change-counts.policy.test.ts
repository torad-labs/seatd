import { expect, test } from "bun:test";
import { given, readStep } from "./_check-agy-records.ts";
import {
  answered,
  asked,
  delegated,
  echoed,
  FIRST,
  failuresOf,
  LATER,
  looked,
  notesOf,
  readAndAnswered,
  STEP,
  shown,
  taskEnded,
  taskStarted,
  withdrawn,
} from "./_check-change-frames.ts";
import { answerOf, MADE } from "./_check-change-scene.ts";
import { AT, EFFORT, ENDLESS, MODEL, STOP, timesOf } from "./_check-change-times.ts";
import { desktopResult } from "./_check-interaction-witness.ts";

/*
 * What a change of model may do to the messages and the work beside its answer. This protects that a message read or
 * shown twice, or never, a turn that ended in an error, and a subagent's command run twice or cut short each fail; that
 * what belongs to a later scenario is not taken for this one's; that a run which asked nothing, because the work was
 * over or agy was out of quota, says so and passes nothing, a refusal still failing; that a change the person dropped
 * to send their message with the model in force is neither made nor paid for with the command; and that nothing moves
 * once they chose to wait.
 */

const REFUSAL = "Stop that work or let it finish first.";
const QUOTA = "agy refused: Individual quota reached. Resets in 30m16s.";
const IN_BACKGROUND = ["changeBackground", "changeSubagent"] as const;
const WAIT = "changeEndlessWait";

test("a message the agent reads twice, or Desktop is shown twice or never, fails", () => {
  for (const name of MADE) {
    for (const message of [FIRST, LATER]) {
      const reads = answerOf(name, { again: [readStep(AT.endedLast, { message, datedAt: AT.endedLast })] });
      expect(failuresOf(reads), name).toEqual([[`the agent's reads of ${message.label}`, "2 times"]]);

      const echoes = answerOf(name, { again: [echoed(AT.endedLast, message)] });
      expect(failuresOf(echoes), name).toEqual([
        [`${message.label} shown to Desktop as taken in`, "2 times"],
      ]);
    }
    const never = answerOf(name, { laterEcho: [] });
    expect(failuresOf(never), name).toEqual([["the later message shown to Desktop as taken in", "never"]]);
  }
});

test("a turn after the change that ended in an error fails, with the error's words", () => {
  for (const name of MADE) {
    const extra = answerOf(name, {
      again: [desktopResult(AT.endedLast, { uuid: undefined, isError: true, said: "agy exited" })],
    });
    expect(failuresOf(extra), name).toEqual([["turns that ended in an error", '"agy exited"']]);
  }
  const twice = answerOf("changeBackground", { again: [desktopResult(AT.endedLast, { uuid: FIRST.uuid })] });
  expect(failuresOf(twice)).toEqual([["one result for the first message", "2 results named the messages"]]);
});

test("a subagent's command that runs twice fails, and one never shown is not said to have run once", () => {
  const { pong } = timesOf("changeSubagent");
  const twice = answerOf("changeSubagent", { again: [delegated(pong, "sub-2")] });
  expect(failuresOf(twice)).toEqual([["the subagent's command run, as Desktop is shown", "2 times"]]);

  expect(answerOf("changeSubagent", { delegated: [] }).verdict).toBe("unanswered");

  const handedOn = answerOf("changeBackground", { again: [delegated(pong, "sub-1")] });
  expect(failuresOf(handedOn)).toEqual([["its command run again after the change", "1 more started"]]);
});

test("a reply, the agent's word on the work, or a model named only in the next scenario is not this one's", () => {
  const planner = Object.fromEntries([
    ["step_index", STEP.again],
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["model", "gemini-4-neon-high"],
  ]);
  for (const name of MADE) {
    const late = answerOf(name, { reply: [shown(AT.next, "PONG")] });
    expect(notesOf(late), name).toContain("the agent never replied PONG");

    const unnamed = answerOf(name, {
      model: [
        ...readAndAnswered(timesOf(name), "no model step").slice(0, 1),
        { at: AT.next, source: "transcript", record: planner },
      ],
    });
    expect(unnamed.verdict, name).toBe("unanswered");
  }
  for (const name of IN_BACKGROUND) {
    const word = answerOf(name, { spoken: [shown(AT.next, "It has finished.")] });
    expect(failuresOf(word), name).toEqual([["its end brought up by the agent", undefined]]);
  }
});

test("work said to be complete before its command's time was up fails", () => {
  for (const name of IN_BACKGROUND) {
    const cut = answerOf(name, { ended: [taskEnded(AT.cut, "completed")] });
    expect(failuresOf(cut), name).toEqual([
      ["its end, as Desktop is told", "completed after 16.0 s, where its command takes 45.0 s"],
    ]);
  }
});

test("a command whose time was up before its stop asks nothing; one gone sooner, or brought back after, fails", () => {
  const over = answerOf("changeStopTask", {
    look: [looked(AT.stopLook, 0)],
    stop: [asked(AT.ended, STOP), answered(AT.ended, STOP)],
  });
  expect(over.verdict).toBe("unanswered");
  expect(notesOf(over)).toContain("the command had run its whole time before its stop");

  const sooner = answerOf("changeStopTask", { look: [looked(AT.stopLook, 0)] });
  expect(sooner.verdict).toBe("failed");

  const at = timesOf("changeStopTask");
  const back = answerOf("changeStopTask", { lookAgain: [looked(at.looked, 1)] });
  expect(failuresOf(back)).toEqual([["the stopped command after the next message", "1 running it again"]]);

  const row = answerOf("changeStopTask", { again: [taskStarted(at.pong, "task-2")] });
  expect(failuresOf(row)).toEqual([["the background work started, as Desktop is shown", "2 times"]]);

  expect(answerOf("changeStopTask", { lookAgain: [] }).verdict).toBe("unanswered");
});

test("a refused change fails though the work had ended before it", () => {
  const made = [answered(AT.change, MODEL, REFUSAL), answered(AT.change, EFFORT)];
  for (const name of [...IN_BACKGROUND, "changeStopTask"] as const) {
    const answer = answerOf(name, { made, ended: [taskEnded(AT.replied, "completed")] });
    expect(failuresOf(answer), name).toEqual([["model change answered", `refused: "${REFUSAL}"`]]);
  }
});

test("a scenario in which agy ran out of quota is unanswered, in agy's words", () => {
  for (const name of MADE) {
    const answer = answerOf(name, {
      result: [desktopResult(timesOf(name).pong, { uuid: LATER.uuid, isError: true, said: QUOTA })],
      reply: [],
    });
    expect(answer.verdict, name).toBe("unanswered");
    expect(notesOf(answer), name).toEqual([`agy is out of quota: "${QUOTA}"`]);

    const elsewhere = answerOf(name, {
      again: [desktopResult(AT.next, { uuid: undefined, isError: true, said: QUOTA })],
    });
    expect(elsewhere.verdict, name).toBe("passed");
  }
});

test("Send with that makes the change or ends the command fails, and so does anything that moves after Wait", () => {
  const name = "changeEndlessKeep";
  const at = timesOf(name);
  const dropped = "the change dropped";
  const made = answerOf(name, { made: [answered(at.made, MODEL)] });
  expect(failuresOf(made)).toEqual([
    [dropped, "answered with success, where the person kept the model in force"],
  ]);

  const refused = answerOf(name, { made: [answered(at.made, MODEL, REFUSAL)] });
  expect(failuresOf(refused)).toEqual([[dropped, `refused: "${REFUSAL}"`]]);

  const ended = answerOf(name, {
    lookAgain: [looked(at.looked, 0, ENDLESS)],
    early: [taskEnded(at.pong, "stopped")],
  });
  expect(failuresOf(ended)).toEqual([
    ["the command after the message was answered", "none runs it any more"],
    ["an end of the command, as Desktop is told", "told as stopped"],
  ]);

  const open = "that card after the hold";
  expect(failuresOf(answerOf(WAIT, { stays: [] }))).toEqual([
    ["the card that stays after Wait", undefined],
    [open, "no card with Switch now and Send with was sent after the Wait"],
  ]);
  expect(failuresOf(answerOf(WAIT, { again: [withdrawn(AT.cut, "c-held-stays")] }))).toEqual([
    [open, "withdrawn or answered within the hold"],
  ]);
  expect(failuresOf(answerOf(WAIT, { given: given(AT.cut, LATER) }))).toEqual([
    ["the held message after the hold", "given to the agent 47.7 s before the hold was over"],
  ]);
  expect(failuresOf(answerOf(WAIT, { made: [answered(AT.cut, MODEL)] }))).toEqual([
    ["the change after the hold", "answered within the hold"],
  ]);
  expect(failuresOf(answerOf(WAIT, { hold: [looked(AT.held, 0, ENDLESS)] }))).toEqual([
    ["the command after the hold", "none runs it any more"],
  ]);
});
