import { describe, expect, test } from "bun:test";
import {
  INBOX_ACTION_REFUSAL,
  INBOX_HOLD,
  INBOX_MAX_LINE_BYTES,
  INBOX_PROTOCOL_VERSION,
  INBOX_REFUSAL,
  inboxAnswerLine,
  readInboxLine,
} from "./inbox.ts";

const LONG_TEXT_CHARACTERS = 10_000;
const LONG_LABEL_CHARACTERS = 500;

function line(request: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({ v: INBOX_PROTOCOL_VERSION, ...request });
}

describe("a request line", () => {
  test("takes a message whose id and text are all it needs, and ignores keys it does not know", () => {
    expect(readInboxLine(line({ id: "a", text: "hi", priority: 9 }))).toEqual({
      kind: "message",
      id: "a",
      text: "hi",
      from: "inbox",
    });
  });

  test("a line names one request: two, or none, are malformed and carry no id to answer on", () => {
    for (const request of [
      { id: "a", text: "hi", stop: true },
      { status: "a", cancel: "a" },
      { stop: true, pending: true },
      {},
    ]) {
      const read = readInboxLine(line(request));
      expect(read).toMatchObject({ kind: "refused", reason: INBOX_REFUSAL.malformed });
      expect(read.kind === "refused" && read.id).toBeUndefined();
    }
  });

  test("stop and pending mean something only as true", () => {
    expect(readInboxLine(line({ stop: false }))).toMatchObject({ kind: "refused", reason: "malformed" });
    expect(readInboxLine(line({ pending: "yes" }))).toMatchObject({ kind: "refused", reason: "malformed" });
  });

  test("status, cancel and now need an id", () => {
    for (const key of ["status", "cancel", "now"]) {
      expect(readInboxLine(line({ [key]: "" }))).toMatchObject({ kind: "refused", reason: "malformed" });
      expect(readInboxLine(line({ [key]: 4 }))).toMatchObject({ kind: "refused", reason: "malformed" });
    }
  });

  test("a message with no text is malformed, carrying its id", () => {
    expect(readInboxLine(line({ id: "a" }))).toMatchObject({ kind: "refused", id: "a", reason: "malformed" });
  });

  test("text is kept as written: no length limit but the line's, and from or id of any length", () => {
    const text = `${"é".repeat(LONG_TEXT_CHARACTERS)}\n\ttabbed`;
    const id = "i".repeat(LONG_LABEL_CHARACTERS);
    expect(readInboxLine(line({ id, text, from: "f".repeat(LONG_LABEL_CHARACTERS) }))).toEqual({
      kind: "message",
      id,
      text,
      from: "f".repeat(LONG_LABEL_CHARACTERS),
    });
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

describe("a request line's size", () => {
  test("a line over the limit is too large whatever it says, and one at it is read", () => {
    const frame = line({ id: "a", text: "" });
    const room = INBOX_MAX_LINE_BYTES - new TextEncoder().encode(frame).byteLength;
    const atLimit = line({ id: "a", text: "x".repeat(room) });
    expect(new TextEncoder().encode(atLimit).byteLength).toBe(INBOX_MAX_LINE_BYTES);
    expect(readInboxLine(atLimit)).toMatchObject({ kind: "message", id: "a" });
    const over = readInboxLine(line({ id: "a", text: "x".repeat(room + 1) }));
    expect(over).toMatchObject({ kind: "refused", reason: INBOX_REFUSAL.tooLarge });
    expect(over.kind === "refused" && over.id).toBeUndefined();
  });

  test("the limit counts bytes, so multi-byte text past it is too large though it has fewer characters", () => {
    const characters = INBOX_MAX_LINE_BYTES / 2;
    expect(readInboxLine(line({ id: "a", text: "é".repeat(characters) }))).toMatchObject({
      kind: "refused",
      reason: "too-large",
    });
  });
});

describe("an answer line", () => {
  test("leaves out each undefined field and ends in one line feed", () => {
    const written = inboxAnswerLine({ id: "a", receipt: "refused", reason: "seat-gone", detail: undefined });
    expect(written).toBe(`${JSON.stringify({ id: "a", receipt: "refused", reason: "seat-gone" })}\n`);
  });

  test("an answer to an action carries its action's key and never an id", () => {
    for (const answer of [
      { cancel: "a", receipt: "done" },
      { now: "a", receipt: "refused", reason: INBOX_ACTION_REFUSAL.alreadyFinal },
      { stop: true, receipt: "refused", reason: INBOX_ACTION_REFUSAL.notWorking },
      { pending: true, receipt: "done", count: 2 },
    ] as const) {
      expect(JSON.parse(inboxAnswerLine(answer))).toEqual(answer);
      expect(Object.keys(JSON.parse(inboxAnswerLine(answer)))).not.toContain("id");
    }
  });
});

describe("an answer line, over a message's life", () => {
  test("entering is a non-final answer on the message's id, and entered says whether the seat was idle", () => {
    expect(JSON.parse(inboxAnswerLine({ id: "a", receipt: "entering" }))).toEqual({
      id: "a",
      receipt: "entering",
    });
    expect(JSON.parse(inboxAnswerLine({ id: "a", receipt: "entered", seatWasIdle: true }))).toEqual({
      id: "a",
      receipt: "entered",
      seatWasIdle: true,
    });
    expect(JSON.parse(inboxAnswerLine({ id: "a", receipt: "entered" }))).toEqual({
      id: "a",
      receipt: "entered",
    });
  });

  test("settled is a final answer on the message's id, and carries nothing of whether the message ran", () => {
    expect(JSON.parse(inboxAnswerLine({ id: "a", receipt: "settled" }))).toEqual({
      id: "a",
      receipt: "settled",
    });
  });

  test("a stop's done carries nothing of what Claude Code queued, which seatd cannot count", () => {
    expect(JSON.parse(inboxAnswerLine({ stop: true, receipt: "done" }))).toEqual({
      stop: true,
      receipt: "done",
    });
  });

  test("a message's detail and its reason's name survive, whatever the reason is", () => {
    const held = JSON.parse(
      inboxAnswerLine({
        id: "a",
        receipt: "held",
        reason: INBOX_HOLD.draftInBox,
        since: "2026-11-20T22:04:05.120Z",
        detail: "he is typing",
      }),
    );
    expect(held).toEqual({
      id: "a",
      receipt: "held",
      reason: "draft-in-box",
      since: "2026-11-20T22:04:05.120Z",
      detail: "he is typing",
    });
    const later = JSON.parse(
      inboxAnswerLine({
        id: "a",
        receipt: "held",
        reason: "stopped-at-desk",
        since: "2026-11-20T22:04:05.120Z",
      }),
    );
    expect(later.reason).toBe("stopped-at-desk");
  });
});

describe("an answer that ends a message with no word on whether it went", () => {
  test("uncertain is a final answer that names why seatd can no longer tell, and is no refusal", () => {
    const written = JSON.parse(
      inboxAnswerLine({ id: "a", receipt: "uncertain", reason: "seat-lost-during-entry" }),
    );
    expect(written).toEqual({ id: "a", receipt: "uncertain", reason: "seat-lost-during-entry" });
    expect(written.receipt).not.toBe("refused");
  });
});

test("hello asks for the durable revision without changing the request version", () => {
  expect(readInboxLine('{"v":1,"hello":true}')).toEqual({ kind: "hello" });
  expect(readInboxLine('{"v":1,"hello":false}')).toMatchObject({ kind: "refused", reason: "malformed" });
  expect(readInboxLine('{"v":1,"hello":true,"status":"x"}')).toMatchObject({
    kind: "refused",
    reason: "malformed",
  });
  const hello = { hello: true, receipt: "done", rev: 3, durable: true, keepsMs: 604_800_000 } as const;
  expect(JSON.parse(inboxAnswerLine(hello))).toEqual(hello);
});
