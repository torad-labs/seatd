import { expect, test } from "bun:test";
import {
  ATTEMPT_STEP,
  BLOCKED,
  EMPTY,
  REPLY_THAT_STOOD,
  RETRY_NOTE_STEP,
  replyStep,
  TOO_LONG,
  TRIES_AGAIN,
} from "./_acp-discard-scene.ts";

import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * `agy` sometimes throws an attempt at its reply away: the attempt was blocked by a content filter, ran past the
 * output limit, or held nothing at all. Only the reply that stood is `agy`'s reply: the session says working from
 * the message to that reply, with no rest in between. `agy` usually says it tries again, but that is no promise, so
 * a turn in which it then stays silent longer than it ever is between two tries is over.
 */

test("of agy's reply steps, only one it marked failed or left empty is an attempt it threw away", () => {
  const cancelled = replyStep(ATTEMPT_STEP, "CANCELED", [["thinking", "Stopped by the person."]]);
  const thoughtOnly = replyStep(ATTEMPT_STEP, "DONE", [["thinking", "Nothing more to do."]]);
  const read = [BLOCKED, TOO_LONG, EMPTY, cancelled, thoughtOnly, REPLY_THAT_STOOD, TRIES_AGAIN].map(
    (record) => parseWakeupStepsFromChunk(JSON.stringify(record))[0],
  );
  expect(read.map((step) => step?.kind === "planner" && step.isDiscarded === true)).toEqual([
    true,
    true,
    true,
    false,
    false,
    false,
    false,
  ]);
  expect(read.at(-1)).toEqual({ kind: "retry_note", stepIndex: RETRY_NOTE_STEP });
});
