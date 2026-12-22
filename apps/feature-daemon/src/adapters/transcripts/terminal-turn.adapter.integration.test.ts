import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  appendFileSync,
  closeSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import type { TerminalTurnRules } from "#features/harnesses/harness.types.ts";
import { TerminalTurns } from "./terminal-turn.adapter.ts";

const RULES: TerminalTurnRules = {
  ended: [{ match: { type: "system", subtype: "turn_duration" }, isInterrupted: false }],
};
const END = `${JSON.stringify({ type: "system", subtype: "turn_duration" })}\n`;
const QUERY = { input: "go", ordinal: 1, rules: RULES } as const;
/** Past what is looked at again to know the file. */
const LONG = 1000;
let folder = "";

beforeAll(() => {
  folder = mkdtempSync(`${tmpdir()}/terminal-turn-`);
});
afterAll(() => rmSync(folder, { recursive: true }));

/** The name of a record, by its place: the rest of it says which transcript. */
function nth(place: string): unknown {
  return expect.stringMatching(new RegExp(`:${place}$`, "u"));
}
function said(text: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
}
function answered(text: string): string {
  const content = [{ type: "text", text }];
  return `${JSON.stringify({ type: "assistant", message: { role: "assistant", content } })}\n`;
}

test("a transcript that grows is read on from where it was left, half a line and all", () => {
  const path = `${folder}/growing.jsonl`;
  const turns = new TerminalTurns();
  writeFileSync(path, said("before") + answered("older") + END + said("go"));
  expect(turns.read(path, QUERY)).toMatchObject({
    state: "running",
    at: nth("3"),
    isOpener: true,
    reply: null,
  });
  const reply = answered("nearly");
  const half = reply.length / 2;
  appendFileSync(path, reply.slice(0, half));
  expect(turns.read(path, QUERY)).toMatchObject({ state: "running", reply: null });
  appendFileSync(path, reply.slice(half) + said("and this"));
  expect(turns.read(path, QUERY)).toMatchObject({
    reply: "nearly",
    others: [{ at: nth("5"), text: "and this" }],
  });
  appendFileSync(path, answered("done") + END + said("go"));
  const ended = { state: "ended", at: nth("3"), reply: "done", others: [{ at: nth("5"), text: "and this" }] };
  expect(turns.read(path, QUERY)).toMatchObject(ended);
  expect(turns.read(path, QUERY)).toMatchObject(ended);
});

test("a transcript written afresh is read from its beginning, whether replaced, cut short or overwritten", () => {
  const path = `${folder}/afresh.jsonl`;
  const turns = new TerminalTurns();
  const old = said("go") + answered("old words, which the new ones do not repeat");
  const other =
    said("start") + answered("new") + said("go") + answered("new again and longer than the old one");
  const running = { state: "running", at: nth("0") } as const;
  writeFileSync(path, old);
  expect(turns.read(path, QUERY)).toMatchObject(running);
  writeFileSync(`${path}.new`, other);
  renameSync(`${path}.new`, path);
  expect(turns.read(path, QUERY)).toMatchObject({
    at: nth("2"),
    reply: "new again and longer than the old one",
  });
  writeFileSync(path, said("go"));
  expect(turns.read(path, QUERY)).toMatchObject({ ...running, reply: null });
  writeFileSync(path, other);
  expect(turns.read(path, QUERY)).toMatchObject({ at: nth("2") });
  writeFileSync(path, said("nothing of the kind"));
  expect(turns.read(path, QUERY)).toBeUndefined();
});

test("an input whose line has no end yet is waited for, not given up", () => {
  const path = `${folder}/unfinished.jsonl`;
  const turns = new TerminalTurns();
  writeFileSync(path, said("before") + said("go").trimEnd());
  expect(turns.read(path, QUERY)).toMatchObject({ state: "waiting", at: null });
  appendFileSync(path, "\n");
  expect(turns.read(path, QUERY)).toMatchObject({ state: "running", at: nth("1") });
});

test("a line without an end is waited for only when it holds the input that is looked for", () => {
  const path = `${folder}/unrelated.jsonl`;
  const turns = new TerminalTurns();
  for (const tail of [END, said("mine"), '{"type":"user","message":{"content":"go']) {
    writeFileSync(path, said("before") + tail.trimEnd());
    expect(turns.read(path, QUERY)).toBeUndefined();
  }
});

test("a record has a name no record of another transcript has", () => {
  const turns = new TerminalTurns();
  const names = ["one", "two"].map((name) => {
    writeFileSync(`${folder}/${name}.jsonl`, said("go"));
    return turns.read(`${folder}/${name}.jsonl`, QUERY)?.at;
  });
  expect(names[0]).toBeString();
  expect(names[1]).not.toBe(names[0]);
});

test("what was read of a running turn's transcript is not read again", () => {
  const path = `${folder}/long.jsonl`;
  const turns = new TerminalTurns();
  const old = said("a message long enough to hold the end of a turn in its place");
  writeFileSync(path, old + said("go") + answered("a long answer ".padEnd(LONG)));
  expect(turns.read(path, QUERY)).toMatchObject({ at: nth("1"), isOpener: false });
  // Only a reader that begins again could see that the first line now ends a turn.
  const descriptor = openSync(path, "r+");
  writeSync(descriptor, `${END.trimEnd()}${" ".repeat(old.length - END.length)}\n`, 0);
  closeSync(descriptor);
  appendFileSync(path, answered("more"));
  expect(turns.read(path, QUERY)).toMatchObject({ at: nth("1"), isOpener: false, reply: "more" });
  expect(new TerminalTurns().read(path, QUERY)).toMatchObject({ at: nth("1"), isOpener: true });
});
