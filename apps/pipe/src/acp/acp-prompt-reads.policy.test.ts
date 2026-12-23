import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { bodyOfRead } from "./acp-prompt-read-match.policy.ts";
import {
  createPromptReads,
  isAwaitingRead,
  isJoinedPromptAwaitingRead,
  type PromptReads,
  withCutRead,
  withPromptSent,
  withRead,
  withUnnamedRead,
} from "./acp-prompt-reads.policy.ts";

/*
 * Which prompt a read in `agy`'s transcript is the read of. The answer decides what a sender is told, so it may not
 * be wrong: a prompt is called read only when `agy` read it, and where the transcript cannot say, no prompt is. The
 * same rule over generated schedules is in `acp-prompt-reads-schedules.policy.test.ts`.
 */

const OPEN = "<USER_REQUEST>";
const CLOSE = "</USER_REQUEST>";
const NOTE_OPEN = "<ADDITIONAL_METADATA>";
const NOTE = `${NOTE_OPEN}\nThe current local time is: 2026-11-27T10:00:00-06:00.\n</ADDITIONAL_METADATA>`;
const REPORT = "Also write a report";
const KEPT = 64;

interface Step {
  readonly content: string | undefined;
  readonly isTruncated: boolean;
}

function text(words: string): JsonRecord {
  return { type: "text", text: words };
}

/** The step `agy` writes when it reads a prompt whose text is `body`. */
function stepOf(body: string): Step {
  return { content: `${OPEN}\n${body}\n${CLOSE}\n${NOTE}`, isTruncated: false };
}

function sent(reads: PromptReads, uuid: string, words: string): PromptReads {
  return withPromptSent(reads, uuid, [text(words)]);
}

test("only complete prompt wrappers yield text; an empty body differs from a missing one", () => {
  expect(bodyOfRead(stepOf(REPORT))).toBe(REPORT);
  expect(bodyOfRead({ content: `${OPEN}\n${REPORT}\n${CLOSE}`, isTruncated: false })).toBe(REPORT);
  expect(bodyOfRead(stepOf(""))).toBe("");
  expect(bodyOfRead({ content: `${OPEN}\nAlso wri…port\n${CLOSE}`, isTruncated: true })).toBeUndefined();
  expect(bodyOfRead({ content: REPORT, isTruncated: false })).toBeUndefined();
  expect(bodyOfRead({ content: `${OPEN}\n${CLOSE}`, isTruncated: false })).toBeUndefined();
  expect(bodyOfRead({ content: undefined, isTruncated: false })).toBeUndefined();
});

test("an exact read settles a retry, but identical prompts stay ambiguous even across repeated reads", () => {
  const rules = `The rules first.\n${CLOSE}\n${NOTE_OPEN}\nabove\n\n`;
  const first = sent(createPromptReads(), "a", REPORT);
  const blocks = [text(rules), text(REPORT), { type: "image", data: "aGk=" }];
  const reads = withPromptSent(withPromptSent(first, "b", blocks), "b", blocks);
  expect(reads.sent.map((prompt) => prompt.uuid)).toEqual(["a", "b"]);

  const cut = withRead(reads, { ...stepOf(rules + REPORT), isTruncated: true });
  expect(cut.read).toBeUndefined();
  const stray = withRead(cut.reads, stepOf("Run the linux suite"));
  expect(stray.read).toBeUndefined();
  const seen = withRead(stray.reads, stepOf(rules + REPORT));

  expect(seen.read).toBe("b");
  expect(isAwaitingRead(seen.reads, "a")).toBe(true);
  expect(isAwaitingRead(seen.reads, "b")).toBe(false);

  const duplicate = sent(seen.reads, "c", REPORT);
  const once = withRead(duplicate, stepOf(REPORT));
  const twice = withRead(once.reads, stepOf(REPORT));
  expect([once.read, twice.read]).toEqual([undefined, undefined]);
  expect(isAwaitingRead(twice.reads, "a")).toBe(true);
  expect(isAwaitingRead(twice.reads, "c")).toBe(true);
});

test("only the newest prompts are kept, and a read of one let go is no prompt's", () => {
  let reads = sent(createPromptReads(), "oldest", "the oldest words");
  for (let index = 0; index < KEPT; index += 1) {
    reads = sent(reads, `later-${index}`, `words ${index}`);
  }

  const seen = withRead(reads, stepOf("the oldest words"));

  expect(reads.sent).toHaveLength(KEPT);
  expect(seen.read).toBeUndefined();
  expect(isAwaitingRead(reads, "oldest")).toBe(false);
});

test("a read agy cut short is the read of the first copy given whose text starts so, of a turn over or not", () => {
  const reads = sent(sent(createPromptReads(), "earlier", "message 1"), "later", "message 10");

  const first = withCutRead(reads, "message 1");
  const second = withCutRead(first.reads, "message 1");

  expect([first.read, second.read]).toEqual(["earlier", "later"]);
  expect(withCutRead(reads, "").read).toBeUndefined();
});

test("a cut read an earlier prompt of this agy's also fits credits nothing: the later message waits for its own read", () => {
  const reads = sent(createPromptReads(), "later", "message 10");
  const own = ["message 1", "message 10"];

  const ambiguous = withCutRead(reads, "message 1", own);

  expect(ambiguous.read).toBeUndefined();
  expect(isAwaitingRead(ambiguous.reads, "later")).toBe(true);
  expect(withCutRead(ambiguous.reads, "message 10", own).read).toBe("later");
  expect(withRead(ambiguous.reads, stepOf("message 10")).read).toBe("later");
});

test("a cut read an earlier prompt of this agy's also fits is not taken by order: the oldest waited on stays unread", () => {
  const reads = sent(createPromptReads(), "later", "message 10");
  const own = ["message 1", "message 10"];

  const counted = withUnnamedRead(reads, { cut: "message 1", oldest: "later", own });
  const named = withUnnamedRead(counted.reads, { cut: "message 10", oldest: "later", own });

  expect([counted.read, counted.joined, counted.isByOrder]).toEqual([undefined, [], false]);
  expect(isAwaitingRead(counted.reads, "later")).toBe(true);
  expect([named.read, named.isByOrder]).toEqual(["later", false]);
});

test("a message given again stands in place of every prompt that carried it, which agy let go of unread", () => {
  const blocks = [text("first words"), text("\n\n"), text("An aside")];
  const before = withPromptSent(createPromptReads(), "turn", blocks, ["aside"]);

  const again = sent(before, "aside", REPORT);

  expect(again.sent.map((copy) => copy.body)).toEqual([REPORT]);
  expect(withRead(again, stepOf("first words\n\nAn aside")).read).toBeUndefined();
  expect(withRead(again, stepOf(REPORT)).read).toBe("aside");
});

test("one prompt giving several messages is the read of each of them, the first named and the rest with it", () => {
  const blocks = [text("message one"), text("message two"), text("message three")];
  const reads = withPromptSent(createPromptReads(), "one", blocks, ["two", "three"]);

  const seen = withRead(reads, stepOf("message onemessage twomessage three"));

  expect(isAwaitingRead(reads, "three")).toBe(true);
  expect([seen.read, seen.joined]).toEqual(["one", ["two", "three"]]);
  expect(isAwaitingRead(seen.reads, "three")).toBe(false);
});

test("a read whose text matches no prompt is, by order, the read of the prompt carrying the oldest message waited on", () => {
  const given = withPromptSent(createPromptReads(), "turn", [text("Count tilings")], ["joined"]);
  const reads = sent(given, "steer", "An aside");

  const counted = withUnnamedRead(reads, { cut: undefined, oldest: "joined" });

  expect([counted.read, counted.joined]).toEqual(["turn", ["joined"]]);
  expect(isAwaitingRead(counted.reads, "joined")).toBe(false);
  expect(isAwaitingRead(counted.reads, "steer")).toBe(true);
});

test("a prompt given with another message awaits its read as that prompt until agy shows it", () => {
  const alone = sent(createPromptReads(), "one", "first");
  const reads = withPromptSent(alone, "one", [text("first"), text("\n\n"), text("second")], ["two"]);

  expect(isJoinedPromptAwaitingRead(alone, "one", [{ uuid: "two" }])).toBe(false);
  expect(isJoinedPromptAwaitingRead(reads, "one", [{ uuid: "two" }])).toBe(true);
  const after = withRead(reads, stepOf("first\n\nsecond"));
  expect(isJoinedPromptAwaitingRead(after.reads, "one", [{ uuid: "two" }])).toBe(false);
  expect(isAwaitingRead(after.reads, "one")).toBe(false);
});
