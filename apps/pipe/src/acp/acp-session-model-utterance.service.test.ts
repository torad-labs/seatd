import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { drawn, frame, result } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";

/*
 * Whose work the session model's checker takes a frame for when an utterance runs from before a turn into it: what is
 * drawn in the turn is the turn's, and what only completes the utterance is not.
 */

const USER_1: TraceEvent = { kind: "user", uuid: "user-1" };
const USER_2: TraceEvent = { kind: "user", uuid: "user-2" };
const PROMPT_1: TraceEvent = { kind: "prompt", launch: 0, prompt: 1, message: "user-1" };
const PROMPT_2: TraceEvent = { kind: "prompt", launch: 0, prompt: 2, message: "user-2" };
const SETTLED: TraceEvent = { kind: "settled", failure: undefined };
const UTTERANCE_BEGUN = frame({
  type: "stream_event",
  event: { type: "message_start", message: { id: "msg-1" } },
});
const UTTERANCE_COMPLETED = frame({
  type: "assistant",
  message: { id: "msg-1", role: "assistant", content: [] },
});

function brokenBy(trace: Trace): readonly string[] {
  return [...new Set(violationsOf(trace, { isEnd: true }).map((violation) => violation.invariant))];
}

/** An utterance begins with no turn open, `during` comes in the turn after it, and `agy` is lost holding that turn. */
function utteranceIntoLostTurn(during: readonly TraceEvent[]): Trace {
  return [
    USER_1,
    PROMPT_1,
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    UTTERANCE_BEGUN,
    USER_2,
    PROMPT_2,
    ...during,
    { kind: "exited", launch: 0 },
    { kind: "prompt_end", prompt: 2, ending: "ended" },
    { kind: "prompt", launch: 1, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "done" },
    result("user-2"),
    SETTLED,
  ];
}

const UTTERANCE_STOPPED = frame({ type: "stream_event", event: { type: "message_stop" } });

test("completing an utterance begun before a turn is not that turn's work, so its message may be given again", () => {
  expect(brokenBy(utteranceIntoLostTurn([UTTERANCE_STOPPED, UTTERANCE_COMPLETED]))).toEqual([]);
});

test.each([
  ["text drawn into it", [drawn("Done half."), UTTERANCE_STOPPED, UTTERANCE_COMPLETED]],
  [
    "another message",
    [
      UTTERANCE_STOPPED,
      UTTERANCE_COMPLETED,
      frame({ type: "assistant", message: { id: "msg-2", role: "assistant", content: [] } }),
    ],
  ],
] as const)("in a turn an earlier utterance runs into, %s is that turn's work", (_name, during) => {
  expect(brokenBy(utteranceIntoLostTurn(during))).toEqual([
    "a message agy was lost holding is given again only if none of its turn's work reached Desktop",
  ]);
});
