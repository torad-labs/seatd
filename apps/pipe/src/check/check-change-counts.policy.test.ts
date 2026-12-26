import { expect, test } from "bun:test";
import { readStep } from "./_check-agy-records.ts";
import {
  AT,
  answered,
  answerOf,
  asked,
  delegated,
  EFFORT,
  echoed,
  FIRST,
  failuresOf,
  LATER,
  looked,
  MODEL,
  NAMES,
  readAndAnswered,
  STEP,
  STOP,
  shown,
  taskEnded,
} from "./_check-change-scene.ts";
import { desktopResult } from "./_check-interaction-witness.ts";
import type { QuestionResult } from "./check-result.types.ts";

/*
 * What a change of model may do to the messages and the work beside its answer. This protects that a message read or
 * shown twice, or never, a turn that ended in an error, and a subagent's command run twice or cut short each fail; that
 * what belongs to a later scenario is not taken for this one's; and that a run which asked nothing, because the work was
 * over or agy was out of quota, says so and passes nothing, a refusal still failing.
 */

const REFUSAL = "Stop that work or let it finish first.";
const QUOTA = "agy refused: Individual quota reached. Resets in 30m16s.";
const IN_BACKGROUND = ["changeBackground", "changeSubagent"] as const;

function notesOf({ measures }: QuestionResult): readonly (string | undefined)[] {
  return measures.map(({ note }) => note);
}

test("a message the agent reads twice, or Desktop is shown twice or never, fails", () => {
  for (const name of NAMES) {
    for (const message of [FIRST, LATER]) {
      const reads = answerOf(name, { again: [readStep(AT.ended, { message, datedAt: AT.ended })] });
      expect(failuresOf(reads), name).toEqual([[`the agent's reads of ${message.label}`, "2 times"]]);

      const echoes = answerOf(name, { again: [echoed(AT.ended, message)] });
      expect(failuresOf(echoes), name).toEqual([
        [`${message.label} shown to Desktop as taken in`, "2 times"],
      ]);
    }
    const never = answerOf(name, { laterEcho: [] });
    expect(failuresOf(never), name).toEqual([["the later message shown to Desktop as taken in", "never"]]);
  }
});

test("a turn after the change that ended in an error fails, with the error's words", () => {
  for (const name of NAMES) {
    const extra = answerOf(name, {
      again: [desktopResult(AT.ended, { uuid: undefined, isError: true, said: "agy exited" })],
    });
    expect(failuresOf(extra), name).toEqual([["turns that ended in an error", '"agy exited"']]);
  }
  const twice = answerOf("changeBackground", { again: [desktopResult(AT.ended, { uuid: FIRST.uuid })] });
  expect(failuresOf(twice)).toEqual([["one result for the first message", "2 results named the messages"]]);
});

test("a subagent's command that runs twice fails, and one never shown is not said to have run once", () => {
  const twice = answerOf("changeSubagent", { again: [delegated(AT.pong, "sub-2")] });
  expect(failuresOf(twice)).toEqual([["the subagent's command run, as Desktop is shown", "2 times"]]);

  expect(answerOf("changeSubagent", { delegated: [] }).verdict).toBe("unanswered");

  const handedOn = answerOf("changeBackground", { again: [delegated(AT.pong, "sub-1")] });
  expect(failuresOf(handedOn)).toEqual([["its command run again after the change", "1 more started"]]);
});

test("a reply, or the agent's word on the work, in the next scenario is not this one's", () => {
  for (const name of NAMES) {
    const late = answerOf(name, { reply: [shown(AT.next, "PONG")] });
    expect(notesOf(late), name).toContain("the agent never replied PONG");
  }
  for (const name of IN_BACKGROUND) {
    const word = answerOf(name, {
      ended: [taskEnded(AT.endedLast, "completed")],
      spoken: [shown(AT.next, "It has finished.")],
    });
    expect(word.verdict, name).toBe("unanswered");
  }
});

test("a model the agent's transcript names only in the next scenario is not this reply's", () => {
  const { model } = { model: "gemini-4-neon-high" };
  const planner = Object.fromEntries([
    ["step_index", STEP.again],
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["model", model],
  ]);
  for (const name of NAMES) {
    const answer = answerOf(name, {
      model: [
        ...readAndAnswered("no model step").slice(0, 1),
        { at: AT.next, source: "transcript", record: planner },
      ],
    });
    expect(answer.verdict, name).toBe("unanswered");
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

test("a command whose time was up before its stop asks nothing, and one gone sooner fails", () => {
  const over = answerOf("changeStopTask", {
    look: [looked(AT.look, 0)],
    stop: [asked(AT.ended, STOP), answered(AT.ended, STOP)],
  });
  expect(over.verdict).toBe("unanswered");
  expect(notesOf(over)).toContain("the command had run its whole time before its stop");

  const sooner = answerOf("changeStopTask", { look: [looked(AT.look, 0)] });
  expect(sooner.verdict).toBe("failed");
});

test("a refused change fails though the work had ended before it", () => {
  const change = [
    asked(AT.change, MODEL),
    asked(AT.change, EFFORT),
    answered(AT.change, MODEL, REFUSAL),
    answered(AT.change, EFFORT),
  ];
  for (const name of [...IN_BACKGROUND, "changeStopTask"] as const) {
    const answer = answerOf(name, { change, ended: [taskEnded(AT.replied, "completed")] });
    expect(failuresOf(answer), name).toEqual([["model change answered", `refused: "${REFUSAL}"`]]);
  }
});

test("a scenario in which agy ran out of quota is unanswered, in agy's words", () => {
  for (const name of NAMES) {
    const answer = answerOf(name, {
      result: [desktopResult(AT.pong, { uuid: LATER.uuid, isError: true, said: QUOTA })],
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
