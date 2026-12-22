import { expect, test } from "bun:test";
import { terminalTurnIn } from "./terminal-turn.policy.ts";

const CLAUDE = { ended: [{ match: { type: "system", subtype: "turn_duration" } }] };
const CODEX = {
  opened: [{ match: { type: "turn_context" } }],
  ended: [{ match: { type: "event_msg", "payload.type": "task_complete" } }],
};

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

function turnOf(since: readonly string[], input: string, before: readonly string[] = []): unknown {
  return terminalTurnIn({ before, since }, input, CLAUDE);
}

test("a turn's reply is what the program said last before its record ends the turn", () => {
  const input = 'do {"id":"a"}';
  const lines = [answered("an older reply"), said(input), answered("first"), answered("done")];
  expect(turnOf(lines.slice(0, 1), input)).toMatchObject({ state: "waiting" });
  const running = { state: "running", isOpener: true, reply: "done", others: [] };
  expect(turnOf(lines, input)).toEqual(running);
  const later = [...lines, END, said("later"), answered("not this")];
  expect(turnOf(later, input)).toEqual({ ...running, state: "ended" });
});

test("a text sent twice is read where it was sent last", () => {
  const before = [said("continue"), answered("one"), END];
  expect(turnOf([], "continue", before)).toMatchObject({ state: "waiting" });
  const since = [said("continue"), answered("two"), END];
  expect(turnOf(since, "continue", before)).toMatchObject({ isOpener: true, reply: "two" });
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
    isOpener: true,
    reply: null,
    others: ["wait, stop", "a steer"],
  });
  expect(turnOf(lines, "a steer")).toMatchObject({ isOpener: false });
});

test("words added to an input before it was sent, and an input sent in one message with it, are told", () => {
  expect(turnOf([said("go and   end with plum"), answered("ok"), END], "go")).toMatchObject({
    isOpener: true,
    others: ["and end with plum"],
  });
  const together = [said("first\nsecond"), said("third"), END];
  expect(turnOf(together, "first")).toMatchObject({ others: ["second", "third"] });
});

test("an input typed while a person's turn ran did not open it", () => {
  expect(turnOf([said("go"), answered("ok"), END], "go", [said("mine first")])).toMatchObject({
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
  const since = [
    message("user", "# AGENTS.md instructions"),
    JSON.stringify({ type: "turn_context", payload: {} }),
    message("user", "go"),
    message("assistant", "gone"),
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
  ];
  expect(terminalTurnIn({ before: [], since }, "go", CODEX)).toEqual({
    state: "ended",
    isOpener: true,
    reply: "gone",
    others: [],
  });
});
