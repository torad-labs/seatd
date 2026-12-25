import { describe, expect, test } from "bun:test";
import {
  INBOX_MAX_LINE_BYTES,
  INBOX_PROTOCOL_VERSION,
  INBOX_REFUSAL,
  inboxAnswerLine,
  readInboxLine,
} from "./inbox.ts";

const LONG_LABEL_CHARACTERS = 500;

function line(request: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({ v: INBOX_PROTOCOL_VERSION, ...request });
}

describe("a request line", () => {
  test("one message keeps its id even when malformed; unknown keys never select another action", () => {
    const request = { id: "a", priority: 9 };
    expect(readInboxLine(line(request))).toMatchObject({ kind: "refused", id: "a", reason: "malformed" });
    expect(readInboxLine(line({ ...request, text: "hi" }))).toEqual({
      kind: "message",
      id: "a",
      text: "hi",
      from: "inbox",
    });
  });

  test("version 1 accepts exactly one discriminator and never acknowledges an ambiguous id", () => {
    expect(INBOX_PROTOCOL_VERSION).toBe(1);
    const commands = [
      { id: "a", text: "hi" },
      { status: "a" },
      { cancel: "a" },
      { now: "a" },
      { stop: true },
      { stopTask: "a" },
      { pending: true },
      { hello: true },
    ];
    const ambiguous = [
      {},
      ...commands.flatMap((left, i) => commands.slice(i + 1).map((right) => ({ ...left, ...right }))),
    ];
    for (const request of ambiguous) {
      const read = readInboxLine(line(request));
      expect(read, line(request)).toMatchObject({ kind: "refused", reason: INBOX_REFUSAL.malformed });
      expect(read.kind === "refused" && read.id).toBeUndefined();
    }
  });

  test("seat commands take only true, and per-message and per-task commands take only a nonempty name", () => {
    const numericId = 4;
    const values = [true, false, "yes", "", numericId];
    const accepted = (key: string): ReturnType<typeof readInboxLine>[] =>
      values.map((value) => readInboxLine(line({ [key]: value }))).filter((read) => read.kind !== "refused");
    for (const key of ["hello", "pending", "stop"] as const) {
      expect(accepted(key), key).toEqual([{ kind: key }]);
    }
    for (const key of ["status", "cancel", "now"] as const) {
      expect(accepted(key), key).toEqual([{ kind: key, id: "yes" }]);
    }
    expect(accepted("stopTask")).toEqual([{ kind: "stopTask", task: "yes" }]);
  });

  test("a control character other than tab and line feed is malformed, whichever it is", () => {
    for (const text of ["a\u0000b", "a\u001bb", "a\u007fb", "a\u0085b", "a\u0008b"]) {
      expect(readInboxLine(line({ id: "a", text }))).toMatchObject({
        kind: "refused",
        id: "a",
        reason: "malformed",
      });
    }
  });
});

test("a message is a person's unless it says a program wrote it, and one that says neither is malformed", () => {
  expect(readInboxLine(line({ id: "a", text: "hi", from: "builder", program: true }))).toEqual({
    kind: "message",
    id: "a",
    text: "hi",
    from: "builder",
    isProgram: true,
  });
  const person = readInboxLine(line({ id: "a", text: "hi", program: false }));
  expect(person).toEqual({ kind: "message", id: "a", text: "hi", from: "inbox" });
  // Read as a person's, a mark written wrong would pass a program's words for theirs.
  for (const program of ["yes", 1, null]) {
    const read = readInboxLine(line({ id: "a", text: "hi", program }));
    expect(read).toMatchObject({ kind: "refused", id: "a", reason: "malformed" });
  }
});

test("the 64 KiB request budget measures encoded bytes, never characters, and refuses before using the id", () => {
  const budget = 65_536;
  expect(INBOX_MAX_LINE_BYTES).toBe(budget);
  const encoder = new TextEncoder();
  const labels = { id: "i".repeat(LONG_LABEL_CHARACTERS), from: "f".repeat(LONG_LABEL_CHARACTERS) };
  const prefix = "first\n\ttabbed";
  const available = budget - encoder.encode(line({ ...labels, text: prefix })).byteLength;
  for (const glyph of ["x", "é", "🪑"]) {
    const width = encoder.encode(glyph).byteLength;
    const text = prefix + glyph.repeat(Math.floor(available / width)) + "x".repeat(available % width);
    const atLimit = line({ ...labels, text });
    expect(encoder.encode(atLimit).byteLength).toBe(budget);
    expect(readInboxLine(atLimit)).toEqual({ kind: "message", ...labels, text });
    const over = readInboxLine(line({ ...labels, text: `${text}!` }));
    expect(over).toMatchObject({ kind: "refused", reason: "too-large" });
    expect(over.kind === "refused" && over.id).toBeUndefined();
  }
});

describe("an answer line", () => {
  test("leaves out each undefined field and ends in one line feed", () => {
    const written = inboxAnswerLine({ id: "a", receipt: "refused", reason: "seat-gone", detail: undefined });
    expect(written).toBe(`${JSON.stringify({ id: "a", receipt: "refused", reason: "seat-gone" })}\n`);
  });
});

test("hello asks for the durable revision without changing the request version", () => {
  expect(readInboxLine('{"v":1,"hello":true}')).toEqual({ kind: "hello" });
  expect(readInboxLine('{"v":1,"hello":false}')).toMatchObject({ kind: "refused", reason: "malformed" });
  expect(readInboxLine('{"v":1,"hello":true,"status":"x"}')).toMatchObject({
    kind: "refused",
    reason: "malformed",
  });
  const hello = { hello: true, receipt: "done", rev: 4, durable: true, keepsMs: 604_800_000 } as const;
  expect(JSON.parse(inboxAnswerLine(hello))).toEqual(hello);
});
