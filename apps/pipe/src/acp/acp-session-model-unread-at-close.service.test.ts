import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, result } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";

/*
 * A request `agy` sent that the session first read after it closed `agy`'s connection is owed no answer, since none
 * can reach `agy`; that holds for that one request alone. `agy` may send two requests under one id, and one of them
 * unread at close owes nothing for the other, nor for a request of another method that is still outstanding under it
 * (the review of #423: a refusal ended a file read, so the permission between them was what stayed owed).
 */

const OWED = "an agent request is answered by the end";
/** The one id `agy` sends both requests under. */
const ID = 1003;
const PERMISSION = "session/request_permission";
const READ = "fs/read_text_file";
const ASK: TraceEvent = { kind: "ask", launch: 0, id: ID, method: PERMISSION };
const REPLY: TraceEvent = { kind: "reply", launch: 0, id: ID, answers: PERMISSION };
const REFUSAL: TraceEvent = { kind: "reply", launch: 0, id: ID, answers: undefined };
const ASK_READ: TraceEvent = { kind: "ask", launch: 0, id: ID, method: READ };

/** `agy` sends `asks` under one id and the session answers with `replies`; it reads `unread` only once it closed `agy`. */
function closedWith(
  asks: readonly TraceEvent[],
  replies: readonly TraceEvent[],
  unread: { readonly id: number; readonly method: string },
): Trace {
  return [
    { kind: "control", id: "d-1", request: { subtype: "initialize" } },
    answer("d-1"),
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    ...asks,
    ...replies,
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    { kind: "input_closed" },
    { kind: "closed", launch: 0, unread: [[unread.id, unread.method]] },
    { kind: "settled", failure: undefined },
  ];
}

/** `agy` asks twice under one id; the session reads the first, and the second only once it has closed `agy`. */
function twoAsksOneUnread(replies: readonly TraceEvent[]): Trace {
  return closedWith([ASK, ASK], replies, { id: ID, method: PERMISSION });
}

/** A file read, a permission and a second file read under one id, the second read unread at close. */
function readPermissionRead(replies: readonly TraceEvent[]): Trace {
  return closedWith([ASK_READ, ASK, ASK_READ], replies, { id: ID, method: READ });
}

function owedIn(trace: Trace): readonly string[] {
  return violationsOf(trace, { isEnd: true })
    .filter((violation) => violation.invariant === OWED)
    .map((violation) => violation.about ?? "");
}

test("of two requests under one id, the one read before the close is owed its answer: none is a violation", () => {
  expect(owedIn(twoAsksOneUnread([]))).toEqual(["[0,1003]"]);
});

test("of two requests under one id, the one read before the close answered and the other unread owes nothing", () => {
  expect(owedIn(twoAsksOneUnread([REPLY]))).toEqual([]);
});

test("a refusal that ended a file read leaves the permission under its id owed, which the unread read does not excuse", () => {
  expect(owedIn(readPermissionRead([REFUSAL, REFUSAL]))).toEqual(["[0,1003]"]);
});

test("a file read refused and a permission answered leave only the unread read, which is owed nothing", () => {
  expect(owedIn(readPermissionRead([REFUSAL, REPLY]))).toEqual([]);
});
