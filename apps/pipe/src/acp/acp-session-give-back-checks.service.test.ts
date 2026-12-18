import { expect, test } from "bun:test";
import type { Trace } from "./_acp-model-trace.ts";
import { result, stop } from "./_acp-model-trace-lines.ts";
import { giveBackViolations } from "./_acp-session-give-back-checks.ts";

/*
 * The bound on giving a message again, from the person's side: once an `agy` let a message go unread twice with no
 * read of its own between, that `agy` is not given it a third time. An `agy` started in place of one that exited
 * holding it was not given it, and may be. The bound is the message's, by its uuid: a message the person sends again,
 * in the same words, is a message of its own, which they can always send.
 */

/** A steered message `agy` let go of unread at a Stop, given back to it, and let go of unread at a second Stop. */
const SPENT: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  { kind: "read", launch: 0, prompt: 1, isCut: false },
  { kind: "user", uuid: "user-2" },
  { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
  { kind: "prompt_end", prompt: 1, ending: "done" },
  ...stop("d-2"),
  { kind: "prompt_end", prompt: 2, ending: "cancelled" },
  result("user-1", true),
  { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
  ...stop("d-3"),
  { kind: "prompt_end", prompt: 3, ending: "cancelled" },
];

/** The same, the second time let go of with `agy` gone. */
const SPENT_BY_EXIT: Trace = [
  ...SPENT.slice(0, SPENT.findLastIndex((event) => event.kind === "prompt") + 1),
  { kind: "exited", launch: 0 },
  { kind: "prompt_end", prompt: 3, ending: "ended" },
];

function given(launch: number, message: string): Trace {
  return [
    { kind: "prompt", launch, prompt: 4, message },
    { kind: "prompt_end", prompt: 4, ending: "done" },
  ];
}

function spentAbout(trace: Trace): readonly (string | undefined)[] {
  return giveBackViolations(trace).map((violation) => violation.about);
}

test("a message the same agy let go of unread twice is not given to that agy a third time", () => {
  expect(spentAbout([...SPENT, ...given(0, "user-2")])).toEqual(["user-2"]);
});

test("a message an agy let go of unread twice, the second time by exiting, may be given to the agy in its place", () => {
  expect(spentAbout([...SPENT_BY_EXIT, ...given(1, "user-2")])).toEqual([]);
});

test("a message the person sends again after one was spent is a message of its own, and may be given", () => {
  expect(spentAbout([...SPENT, { kind: "user", uuid: "user-3" }, ...given(0, "user-3")])).toEqual([]);
});

test("a read of the agy's own between the two let-gos is new evidence, and the message may be given again", () => {
  const givenBack = SPENT.findLastIndex((event) => event.kind === "prompt");
  const readSince: Trace = [
    ...SPENT.slice(0, givenBack),
    { kind: "read", launch: 0, prompt: 1, isCut: false },
    ...SPENT.slice(givenBack),
  ];
  expect(spentAbout([...readSince, ...given(0, "user-2")])).toEqual([]);
});
