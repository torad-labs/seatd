import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { echo, frame, result } from "./_acp-model-trace-lines.ts";
import { readViolations } from "./_acp-session-read-checks.ts";
import { NOT_READ_NOTICE } from "./acp-give-back.service.ts";
import { warningFrame } from "./acp-notifications.policy.ts";

/*
 * A message joined to a prompt (`takeHeldBehind`) is carried by it as its first message is: `agy` taking that prompt
 * holds it, so an echo before `agy` reads or finishes it is early; `agy` finishing it has read it; and the turn's
 * result owes it its echo, however an earlier prompt carrying it ended. One echo stands with no read: that of a
 * message shown to the person as not read, which is the echo with the line saying so right under it.
 */

/** The line under a message the person is shown though `agy` showed no read of it. */
const NOT_READ: TraceEvent = frame(warningFrame("session-1", "notice-1", NOT_READ_NOTICE));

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

test("a joined message must echo after its prompt is read or finished, and before the result, unless the line under it says agy showed no read", () => {
  const given = JOINED.findLastIndex((event) => event.kind === "prompt") + 1;
  expect(brokenOf([...JOINED.slice(0, given), echo("user-2")])).toEqual([
    "an echo before agy read the message (user-2)",
  ]);
  expect(brokenOf([...JOINED, echo("user-3"), echo("user-2"), result("user-1")])).toEqual([]);
  expect(brokenOf([...JOINED, echo("user-3"), result("user-1")])).toEqual([
    "a result while a steered message was not shown (user-2)",
  ]);

  // Shown as not read, the echo stands with the line right under it. Anything between them leaves the echo early
  // and the line under no message, and a message shown so is not given to `agy` again.
  const shownUnread: Trace = [...JOINED.slice(0, given), echo("user-2"), NOT_READ];
  expect(brokenOf(shownUnread)).toEqual([]);
  const apart: Trace = [
    ...JOINED.slice(0, given),
    echo("user-2"),
    { kind: "user", uuid: "user-4" },
    NOT_READ,
  ];
  expect(brokenOf(apart)).toEqual([
    "an echo before agy read the message (user-2)",
    "a not-read line under no message shown unread (undefined)",
  ]);
  const again: Trace = [...shownUnread, { kind: "prompt", launch: 0, prompt: 4, message: "user-2" }];
  expect(brokenOf(again)).toEqual(["a message shown as not read was given to agy again (user-2)"]);

  // Under a message given to an `agy` whose reads were never seen, the line stands once it was given twice, as it says.
  // It never stands under one `agy` read.
  const unseen: Trace = [
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "user", uuid: "user-2" },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    echo("user-2"),
  ];
  const misplaced = "a not-read line under no message shown unread (undefined)";
  expect(brokenOf([...unseen, NOT_READ])).toEqual([misplaced]);
  const givenTwice: Trace = [
    ...unseen.slice(0, -1),
    { kind: "prompt_end", prompt: 1, ending: "cancelled" },
    { kind: "prompt_end", prompt: 2, ending: "cancelled" },
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "cancelled" },
    echo("user-2"),
  ];
  expect(brokenOf([...givenTwice, NOT_READ])).toEqual([]);
  expect(brokenOf([...JOINED, echo("user-3"), echo("user-2"), NOT_READ])).toEqual([misplaced]);
});

/**
 * A steered message given to a fresh `agy` whose reads cannot be seen yet, so shown as it was given, lost with that
 * `agy`, and given again to the next once that one's reads can be seen.
 */
const LOST_UNSEEN: Trace = [
  { kind: "user", uuid: "user-1" },
  echo("user-1"),
  { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
  { kind: "user", uuid: "user-2" },
  { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
  echo("user-2"),
  { kind: "exited", launch: 0 },
  { kind: "prompt_end", prompt: 1, ending: "ended" },
  { kind: "prompt_end", prompt: 2, ending: "ended" },
  { kind: "prompt", launch: 1, prompt: 3, message: "user-1" },
  { kind: "read", launch: 1, prompt: 3, isCut: false },
];

test("a replacement with visible reads cannot echo an unseen message early, even when joined", () => {
  const own: Trace = [{ kind: "prompt", launch: 1, prompt: 4, message: "user-2" }];
  const joined: Trace = [
    { kind: "user", uuid: "user-3" },
    { kind: "prompt", launch: 1, prompt: 4, message: "user-3", joined: ["user-2"] },
  ];
  for (const [how, again] of Object.entries({ own, joined })) {
    expect(brokenOf([...LOST_UNSEEN, ...again, echo("user-2")]), how).toEqual([
      "an echo before agy read the message (user-2)",
    ]);
  }
});
