import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import {
  createPromptReads,
  isAwaitingRead,
  type PromptReads,
  withCutRead,
  withPromptSent,
  withRead,
  withUnnamedRead,
} from "./acp-prompt-reads.policy.ts";

/* Mode-aware `/plan ` matching, bare-prefix guards, and competing lost-copy protection (`acp-prompt-read-match.policy.ts`). */

const OPEN = "<USER_REQUEST>";
const CLOSE = "</USER_REQUEST>";
const NOTE =
  "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-19T17:27:22-06:00.\n</ADDITIONAL_METADATA>";

function text(words: string): JsonRecord {
  return { type: "text", text: words };
}

function stepOf(body: string): { readonly content: string; readonly isTruncated: false } {
  return { content: `${OPEN}\n${body}\n${CLOSE}\n${NOTE}`, isTruncated: false };
}

function sent(reads: PromptReads, uuid: string, words: string, isPlanMode = false): PromptReads {
  return withPromptSent(reads, uuid, [text(words)], { isPlanMode });
}

test("a plan-mode read carrying agy's /plan prefix matches only in plan mode, whole or cut short", () => {
  const defaultReads = sent(sent(createPromptReads(), "a", "Why does this merge?"), "b", "That is wrong");
  expect(withRead(defaultReads, stepOf("/plan That is wrong")).read).toBeUndefined();
  expect(withCutRead(defaultReads, "/plan Why does this").read).toBeUndefined();

  const planReads = sent(
    sent(createPromptReads(), "a", "Why does this merge?", true),
    "b",
    "That is wrong",
    true,
  );
  const own = [
    { body: "Why does this merge?", isPlanMode: true },
    { body: "That is wrong", isPlanMode: true },
  ];

  const full = withRead(planReads, stepOf("/plan That is wrong"), { isPlanMode: true });
  const cut = withCutRead(full.reads, "/plan Why does this", own, { isPlanMode: true });

  expect(full.read).toBe("b");
  expect(cut.read).toBe("a");
  expect(withCutRead(planReads, "/plan ", own, { isPlanMode: true }).read).toBeUndefined();
});

test("a bare truncated /plan prefix in plan mode never credits a literal /plan prompt", () => {
  const literal = sent(createPromptReads(), "lit", "/plan backup");

  expect(withCutRead(literal, "/plan ", [], { isPlanMode: true }).read).toBeUndefined();
  expect(withCutRead(literal, "/pl", [], { isPlanMode: true }).read).toBeUndefined();
  expect(withCutRead(literal, "/plan ", [], { isPlanMode: false }).read).toBe("lit");

  const own = [{ body: "/plan backup", isPlanMode: true }];
  const barePlan = withUnnamedRead(literal, [], {
    cut: "/plan ",
    body: undefined,
    oldest: "lit",
    own,
    isPlanMode: true,
  });
  const barePl = withUnnamedRead(literal, [], {
    cut: "/pl",
    body: undefined,
    oldest: "lit",
    own,
    isPlanMode: true,
  });
  expect([barePlan.read, barePlan.isByOrder]).toEqual([undefined, false]);
  expect([barePl.read, barePl.isByOrder]).toEqual([undefined, false]);
  expect(isAwaitingRead(barePl.reads, "lit")).toBe(true);
});

test("a literal /plan prompt still matches itself, and clashes with an unprefixed prompt in plan mode", () => {
  const literalOnly = sent(createPromptReads(), "lit", "/plan check build");
  expect(withRead(literalOnly, stepOf("/plan check build")).read).toBe("lit");

  const both = sent(sent(createPromptReads(), "plain", "check build", true), "lit", "/plan check build");
  const ambiguous = withRead(both, stepOf("/plan check build"), { isPlanMode: true });
  expect(ambiguous.read).toBeUndefined();
  expect(isAwaitingRead(ambiguous.reads, "plain")).toBe(true);
  expect(isAwaitingRead(ambiguous.reads, "lit")).toBe(true);
});

test("a competing lost copy declines a plan-prefixed match and is consumed without crediting the new prompt", () => {
  const lostCopy = { uuid: "old", body: "/plan backup", joined: [] };
  const reads = sent(createPromptReads(), "new", "backup", true);

  const named = withRead(reads, stepOf("/plan backup"), { isPlanMode: true, lost: [lostCopy] });
  expect(named.read).toBeUndefined();
  expect(isAwaitingRead(named.reads, "new")).toBe(true);

  const unnamed = withUnnamedRead(named.reads, [lostCopy], {
    cut: undefined,
    body: "/plan backup",
    oldest: "new",
    own: [{ body: "backup", isPlanMode: true }],
    isPlanMode: true,
  });
  expect([unnamed.read, unnamed.joined, unnamed.lost]).toEqual([undefined, [], []]);
  expect(isAwaitingRead(unnamed.reads, "new")).toBe(true);
});
