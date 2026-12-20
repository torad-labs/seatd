import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import {
  bodyOfPrompt,
  bodyOfRead,
  createPromptReads,
  isAwaitingRead,
  isJoinedPromptAwaitingRead,
  type PromptReads,
  withCutRead,
  withJoinedTurnedAway,
  withPromptCopy,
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

test("the text agy writes for a prompt is every text block of it, joined with nothing between them", () => {
  const prompt = [text("The rules first.\n\n"), text("Run it"), { type: "image", data: "aGk=" }];

  expect(bodyOfPrompt(prompt)).toBe("The rules first.\n\nRun it");
});

test("a read gives back the prompt's own text, with or without the note agy adds after it", () => {
  expect(bodyOfRead(stepOf(REPORT))).toBe(REPORT);
  expect(bodyOfRead({ content: `${OPEN}\n${REPORT}\n${CLOSE}`, isTruncated: false })).toBe(REPORT);
  expect(bodyOfRead(stepOf(""))).toBe("");
});

test("a prompt that itself holds agy's closing marks is read back whole", () => {
  const body = `see\n${CLOSE}\n${NOTE_OPEN}\nabove`;

  expect(bodyOfRead(stepOf(body))).toBe(body);
});

test("a read agy cut short, or one in no shape the bridge knows, gives back no text", () => {
  expect(bodyOfRead({ content: `${OPEN}\nAlso wri…port\n${CLOSE}`, isTruncated: true })).toBeUndefined();
  expect(bodyOfRead({ content: REPORT, isTruncated: false })).toBeUndefined();
  expect(bodyOfRead({ content: `${OPEN}\n${CLOSE}`, isTruncated: false })).toBeUndefined();
  expect(bodyOfRead({ content: undefined, isTruncated: false })).toBeUndefined();
});

test("a read holding exactly one prompt's text is that prompt's read, and the others still await theirs", () => {
  let reads = sent(createPromptReads(), "a", "Run the mac suite");
  reads = sent(reads, "b", REPORT);

  const seen = withRead(reads, stepOf(REPORT));

  expect(seen.read).toBe("b");
  expect(isAwaitingRead(seen.reads, "a")).toBe(true);
  expect(isAwaitingRead(seen.reads, "b")).toBe(false);
});

test("a short prompt is not the read of a longer prompt that holds its text", () => {
  let reads = sent(createPromptReads(), "long", "Step 1 of 12: run the mac suite");
  reads = sent(reads, "short", "1");

  const seen = withRead(reads, stepOf("Step 1 of 12: run the mac suite"));

  expect(seen.read).toBe("long");
  expect(isAwaitingRead(seen.reads, "short")).toBe(true);
});

test("a read that two prompts' text both match is neither's, however many such reads are seen", () => {
  let reads = sent(createPromptReads(), "first", "ok");
  reads = sent(reads, "second", "ok");

  const once = withRead(reads, stepOf("ok"));
  const twice = withRead(once.reads, stepOf("ok"));

  expect([once.read, twice.read]).toEqual([undefined, undefined]);
  expect(isAwaitingRead(twice.reads, "first")).toBe(true);
  expect(isAwaitingRead(twice.reads, "second")).toBe(true);
});

test("a read agy cut short, and a read of nothing the bridge gave, are no prompt's", () => {
  const reads = sent(createPromptReads(), "a", REPORT);

  const cut = withRead(reads, { content: `${OPEN}\nAlso…`, isTruncated: true });
  const stray = withRead(reads, stepOf("Run the linux suite"));

  expect([cut.read, stray.read]).toEqual([undefined, undefined]);
  expect(isAwaitingRead(cut.reads, "a")).toBe(true);
  expect(isAwaitingRead(stray.reads, "a")).toBe(true);
});

test("a prompt given again takes the place of its earlier attempt, so the one read of it is its read", () => {
  const again = sent(sent(createPromptReads(), "a", REPORT), "a", REPORT);

  const seen = withRead(again, stepOf(REPORT));

  expect(again.sent).toHaveLength(1);
  expect(seen.read).toBe("a");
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

  const counted = withUnnamedRead(reads, [], { cut: "message 1", body: undefined, oldest: "later", own });
  const named = withUnnamedRead(counted.reads, [], {
    cut: "message 10",
    body: undefined,
    oldest: "later",
    own,
  });

  expect([counted.read, counted.joined, counted.isByOrder]).toEqual([undefined, [], false]);
  expect(isAwaitingRead(counted.reads, "later")).toBe(true);
  expect([named.read, named.isByOrder]).toEqual(["later", false]);
});

test("a prompt given again in place of one turned away replaces that one only: a copy kept from before stays", () => {
  const kept = withPromptCopy(createPromptReads(), "a", [text("first words")]);
  const refused = withPromptCopy(kept, "a", [text(REPORT)]);

  const again = sent(refused, "a", REPORT);

  expect(again.sent.map((copy) => copy.body)).toEqual(["first words", REPORT]);
});

test("one prompt giving several messages is the read of each of them, the first named and the rest with it", () => {
  const blocks = [text("message one"), text("message two"), text("message three")];
  const reads = withPromptCopy(createPromptReads(), "one", blocks, ["two", "three"]);

  const seen = withRead(reads, stepOf("message onemessage twomessage three"));

  expect(isAwaitingRead(reads, "three")).toBe(true);
  expect([seen.read, seen.joined]).toEqual(["one", ["two", "three"]]);
  expect(isAwaitingRead(seen.reads, "three")).toBe(false);
});

test("a prompt giving several messages that agy turned away no longer holds the ones given after the first", () => {
  const reads = withPromptCopy(
    createPromptReads(),
    "one",
    [text("message one"), text("message two")],
    ["two"],
  );

  const turnedAway = withJoinedTurnedAway(reads, "one");

  expect(isAwaitingRead(turnedAway, "two")).toBe(false);
  expect(isAwaitingRead(turnedAway, "one")).toBe(true);
});

test("a read whose text matches no prompt is, by order, the read of the prompt carrying the oldest message waited on", () => {
  let reads = withPromptCopy(createPromptReads(), "turn", [text("Count tilings")], ["joined"]);
  reads = withPromptCopy(reads, "steer", [text("An aside")]);

  const counted = withUnnamedRead(reads, [], { cut: undefined, body: "An aside ", oldest: "joined" });

  expect([counted.read, counted.joined]).toEqual(["turn", ["joined"]]);
  expect(isAwaitingRead(counted.reads, "joined")).toBe(false);
  expect(isAwaitingRead(counted.reads, "steer")).toBe(true);
});

test("a read of a copy a lost agy kept is no prompt's read, and is matched to that copy once", () => {
  const reads = withPromptCopy(createPromptReads(), "again", [text("An aside\n\nthen push")]);
  const copy = { uuid: "aside", body: "An aside", joined: [] };

  const counted = withUnnamedRead(reads, [copy], { cut: undefined, body: "An aside", oldest: "again" });
  const later = withUnnamedRead(counted.reads, counted.lost, {
    cut: undefined,
    body: "An aside",
    oldest: "again",
  });

  expect([counted.read, counted.joined, counted.lost]).toEqual([undefined, [], []]);
  expect(isAwaitingRead(counted.reads, "again")).toBe(true);
  expect(later.read).toBe("again");
});

test("a read of a copy a lost agy kept is the read of the message it carried that this agy was given again", () => {
  const blocks = [text("Count tilings"), text("\n\n"), text("An aside")];
  const reads = withPromptSent(createPromptReads(), "turn", blocks, ["aside"]);
  const copy = { uuid: "aside", body: "An aside", joined: [] };

  const counted = withUnnamedRead(reads, [copy], { cut: "An as", body: undefined, oldest: "turn" });

  expect([counted.read, counted.joined, counted.lost]).toEqual([undefined, ["aside"], []]);
  expect(isAwaitingRead(counted.reads, "turn")).toBe(true);
});

test("reading a joined prompt marks that joined prompt read even when an earlier unjoined copy remains", () => {
  const withOldCopy = withPromptCopy(createPromptReads(), "one", [text("first")]);
  const withJoined = withPromptCopy(
    withOldCopy,
    "one",
    [text("first"), text("\n\n"), text("second")],
    ["two"],
  );

  expect(isJoinedPromptAwaitingRead(withJoined, "one", [{ uuid: "two" }])).toBe(true);
  const afterJoinedRead = withRead(withJoined, stepOf("first\n\nsecond"));
  expect(isAwaitingRead(afterJoinedRead.reads, "one")).toBe(true);
  expect(isJoinedPromptAwaitingRead(afterJoinedRead.reads, "one", [{ uuid: "two" }])).toBe(false);
});

test("a plan-mode read carrying agy's /plan prefix matches the sent prompt, whole or cut short", () => {
  const reads = sent(sent(createPromptReads(), "a", "Why does this merge?"), "b", "That is wrong");

  const full = withRead(reads, stepOf("/plan That is wrong"));
  const cut = withCutRead(full.reads, "/plan Why does this", ["Why does this merge?", "That is wrong"]);

  expect(full.read).toBe("b");
  expect(cut.read).toBe("a");
  expect(withCutRead(reads, "/plan ").read).toBeUndefined();
});

test("a literal /plan prompt still matches itself, and clashes with an unprefixed prompt of the same text", () => {
  const literalOnly = sent(createPromptReads(), "lit", "/plan check build");
  expect(withRead(literalOnly, stepOf("/plan check build")).read).toBe("lit");

  const both = sent(sent(createPromptReads(), "plain", "check build"), "lit", "/plan check build");
  const ambiguous = withRead(both, stepOf("/plan check build"));
  expect(ambiguous.read).toBeUndefined();
  expect(isAwaitingRead(ambiguous.reads, "plain")).toBe(true);
  expect(isAwaitingRead(ambiguous.reads, "lit")).toBe(true);
});
