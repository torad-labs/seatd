import { expect, test } from "bun:test";
import type { Trace } from "./_acp-model-trace.ts";
import { echo, result } from "./_acp-model-trace-lines.ts";
import { readViolations } from "./_acp-session-read-checks.ts";

/*
 * A message joined to a prompt (`takeHeldBehind`) is carried by it as its first message is: `agy` taking that prompt
 * holds it, so an echo before `agy` reads or finishes it is early; `agy` finishing it has read it; and the turn's
 * result owes it its echo, however an earlier prompt carrying it ended.
 */

/**
 * A turn whose `agy` reads its opening prompt, turns away a steered message's prompt, and takes a later prompt that
 * carries that message joined behind another, finishing it.
 */
const JOINED: Trace = [
  { kind: "user", uuid: "user-1" },
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  { kind: "read", launch: 0, prompt: 1, isCut: false },
  { kind: "user", uuid: "user-2" },
  { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
  { kind: "prompt_end", prompt: 2, ending: "refused" },
  { kind: "user", uuid: "user-3" },
  { kind: "prompt", launch: 0, prompt: 3, message: "user-3", joined: ["user-2"] },
  { kind: "prompt_end", prompt: 1, ending: "done" },
  { kind: "prompt_end", prompt: 3, ending: "done" },
];

function brokenOf(trace: Trace): readonly string[] {
  return readViolations(trace).map((violation) => `${violation.subject} (${violation.about})`);
}

test("agy finishing a prompt has read the message joined to it, so its echo then is not early", () => {
  expect(brokenOf([...JOINED, echo("user-3"), echo("user-2"), result("user-1")])).toEqual([]);
});

test("an echo of a message joined to a prompt agy took, before agy read or finished it, is early", () => {
  const given = JOINED.findLastIndex((event) => event.kind === "prompt") + 1;
  expect(brokenOf([...JOINED.slice(0, given), echo("user-2")])).toEqual([
    "an echo before agy read the message (user-2)",
  ]);
});

test("a result while a message joined to a prompt agy took is unshown is a message left in the waiting band", () => {
  expect(brokenOf([...JOINED, echo("user-3"), result("user-1")])).toEqual([
    "a result while a steered message was not shown (user-2)",
  ]);
});
