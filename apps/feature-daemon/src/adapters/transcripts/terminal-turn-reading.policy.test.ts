import { expect, test } from "bun:test";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { TerminalTurnRules } from "#features/harnesses/harness.types.ts";
import type { TerminalTurn } from "./terminal-turn.policy.ts";
import { TurnReading } from "./terminal-turn-reading.policy.ts";

const THIRD = 3;
const STOPPED = "[Request interrupted by user]";
/** As the shipped profiles say it. */
function rulesOf(program: "claude" | "codex"): TerminalTurnRules {
  const rules = builtInProfileOf(program).terminalTurn;
  if (rules === undefined) {
    throw new Error(`the profile of ${program} does not say how a turn ends`);
  }
  return rules;
}
const CLAUDE = rulesOf("claude");
const CODEX = rulesOf("codex");

function said(text: string, extra: object = {}): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: text }, ...extra });
}
function answered(text: string, extra: object = {}): string {
  return JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
    ...extra,
  });
}
const END = JSON.stringify({ type: "system", subtype: "turn_duration" });

function read(
  lines: readonly string[],
  asked: ConstructorParameters<typeof TurnReading>[0],
  rules: TerminalTurnRules,
): TerminalTurn | undefined {
  const reading = new TurnReading(asked, rules);
  for (const line of lines) {
    reading.add(line);
  }
  return reading.turn;
}

function turnOf(lines: readonly string[], text: string, ordinal = 1): TerminalTurn | undefined {
  return read(lines, { text, ordinal }, CLAUDE);
}

test("a turn's reply is what the program said last before its record ends the turn", () => {
  const input = 'do {"id":"a"}';
  const lines = [answered("an older reply"), said(input), answered("first"), answered("done")];
  expect(turnOf(lines.slice(0, 1), input)).toBeUndefined();
  const running = {
    state: "running",
    at: 1,
    isOpener: true,
    reply: "done",
    isInterrupted: false,
    others: [],
  } as const;
  expect(turnOf(lines, input)).toEqual(running);
  const later = [...lines, END, said("later"), answered("not this")];
  expect(turnOf(later, input)).toEqual({ ...running, state: "ended" });
});

test("a text sent twice is read at the occurrence it was confirmed on, and a copy of a record is no occurrence", () => {
  const twice = [
    said("continue", { uuid: "a" }),
    answered("one"),
    END,
    said("continue", { uuid: "a" }),
    said("continue", { uuid: "b" }),
    answered("two"),
    END,
  ];
  expect(turnOf(twice, "continue")).toMatchObject({ at: 0, reply: "one" });
  expect(turnOf(twice, "continue", 2)).toMatchObject({ at: 4, reply: "two" });
  expect(turnOf(twice, "continue", THIRD)).toBeUndefined();
});

test("an occurrence its confirmation did not count, for how it is spelled, is not counted here either", () => {
  const spelled = said("continue").replace("continue", "cont\\u0069nue");
  const lines = [spelled, answered("old"), END, said("continue"), answered("new"), END];
  expect(JSON.parse(spelled)).toEqual(JSON.parse(said("continue")));
  expect(turnOf(lines, "continue")).toMatchObject({ at: 3, reply: "new" });
});

test("a note of the program's own that holds the words is no proof that they were said", () => {
  for (const own of [{ isMeta: true }, { isSidechain: true }]) {
    const lines = [said("check logs", own), answered("something else"), END];
    expect(turnOf(lines, "check logs")).toBeUndefined();
  }
});

test("a turn somebody stopped is told from one that was finished", () => {
  const stopped = said("", { message: { role: "user", content: [{ type: "text", text: STOPPED }] } });
  expect(turnOf([said("go"), answered("so far"), stopped, said("next")], "go")).toMatchObject({
    state: "ended",
    isInterrupted: true,
    others: [],
  });
});

test("what a person typed into the turn is told, and the program's own notes and helpers are not", () => {
  const queued = { type: "attachment", attachment: { type: "queued_command", prompt: "a steer" } };
  const lines = [
    said("go"),
    said("a caveat", { isMeta: true }),
    said("a helper's brief", { isSidechain: true }),
    answered("a helper's reply", { isSidechain: true }),
    said("wait,   stop"),
    JSON.stringify(queued),
    "not json",
    END,
  ];
  expect(turnOf(lines, "go")).toEqual({
    state: "ended",
    at: 0,
    isOpener: true,
    reply: null,
    isInterrupted: false,
    others: [
      { at: 4, text: "wait, stop" },
      { at: 5, text: "a steer" },
    ],
  });
  expect(turnOf(lines, "a steer")).toMatchObject({ isOpener: false });
});

test("words added to an input before it was sent, and an input sent in one message with it, are told", () => {
  expect(turnOf([said("go and   end with plum"), answered("ok"), END], "go")).toMatchObject({
    isOpener: true,
    others: [{ at: 0, text: "and end with plum" }],
  });
  const together = [said("first\nsecond"), said("third"), END];
  expect(turnOf(together, "first")).toMatchObject({
    others: [
      { at: 0, text: "second" },
      { at: 1, text: "third" },
    ],
  });
});

test("an input typed while a person's turn ran did not open it", () => {
  expect(turnOf([said("mine first"), said("go"), answered("ok"), END], "go")).toMatchObject({
    state: "ended",
    isOpener: false,
  });
});

test("a Codex rollout ends its turn by its own record, and its instructions are no input", () => {
  const message = (role: string, text: string): string =>
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role, content: [{ type: "input_text", text }] },
    });
  const event = (type: string): string => JSON.stringify({ type: "event_msg", payload: { type } });
  const lines = [
    message("user", "# AGENTS.md instructions"),
    JSON.stringify({ type: "turn_context", payload: {} }),
    message("user", "go"),
    message("assistant", "gone"),
  ];
  const turn = { state: "ended", isOpener: true, reply: "gone", others: [] };
  const input = { text: "go", ordinal: 1 };
  expect(read([...lines, event("task_complete")], input, CODEX)).toMatchObject({
    ...turn,
    isInterrupted: false,
  });
  expect(read([...lines, event("turn_aborted")], input, CODEX)).toMatchObject({
    ...turn,
    isInterrupted: true,
  });
});
