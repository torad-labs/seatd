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

/** A steered message `agy` lets go of unread at a Stop, is given back, and lets go of unread at a second Stop. */
const FIRST_STOP: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  { kind: "read", launch: 0, prompt: 1, isCut: false },
  { kind: "user", uuid: "user-2" },
  { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
  { kind: "prompt_end", prompt: 1, ending: "done" },
  ...stop("d-2"),
  { kind: "prompt_end", prompt: 2, ending: "cancelled" },
  result("user-1", true),
];
const GIVEN_BACK: Trace = [{ kind: "prompt", launch: 0, prompt: 3, message: "user-2" }];
const SECOND_STOP: Trace = [...stop("d-3"), { kind: "prompt_end", prompt: 3, ending: "cancelled" }];

function given(launch: number, message: string): Trace {
  return [
    { kind: "prompt", launch, prompt: 4, message },
    { kind: "prompt_end", prompt: 4, ending: "done" },
  ];
}

function spentAbout(trace: Trace): readonly (string | undefined)[] {
  return giveBackViolations(trace).map((violation) => violation.about);
}

test("the third-give bound follows one message on one agent without fresh intervening read evidence", () => {
  const twice = [...FIRST_STOP, ...GIVEN_BACK, ...SECOND_STOP];
  const read: Trace = [{ kind: "read", launch: 0, prompt: 1, isCut: false }];
  const lost: Trace = [
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 3, ending: "ended" },
  ];
  const cases: readonly [string, Trace, number, string, readonly string[]][] = [
    ["same message", twice, 0, "user-2", ["user-2"]],
    ["agent replaced", [...FIRST_STOP, ...GIVEN_BACK, ...lost], 1, "user-2", []],
    ["different uuid", [...twice, { kind: "user", uuid: "user-3" }], 0, "user-3", []],
    ["new read between stops", [...FIRST_STOP, ...read, ...GIVEN_BACK, ...SECOND_STOP], 0, "user-2", []],
  ];
  for (const [label, prefix, launch, message, expected] of cases) {
    expect(spentAbout([...prefix, ...given(launch, message)]), label).toEqual(expected);
  }
});
