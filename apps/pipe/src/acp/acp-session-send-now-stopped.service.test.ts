import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer } from "./_acp-model-trace-lines.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { PressQueue } from "./acp-send-now.types.ts";

/*
 * The Send now checker on a message behind one a Stop reached: the stopped message's result comes before any message
 * sent now, so nothing passes it, and `too_late` is right only while a message that will run stands ahead of it.
 */

const TOO_LATE = "it was answered too late while it was the next message to run";

/** `user-1` runs and the others wait as `atPress` says when Send now on `user-2` is answered `too_late`. */
function pressed(atPress: Partial<PressQueue>): readonly string[] {
  const request = wireObject([
    ["subtype", "update_queued_message"],
    ["message_uuid", "user-2"],
    ["priority", "now"],
  ]);
  const snapshot = { queue: [], taken: undefined, stopped: [], withdrawn: [], ...atPress };
  const sent = ["user-1", "user-3", "user-4", "user-2"].map((uuid): TraceEvent => ({ kind: "user", uuid }));
  const trace: Trace = [
    { kind: "opened", launch: 0 },
    ...sent,
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "control", id: "d-1", request, atPress: snapshot },
    answer("d-1", { outcome: "too_late" }),
    { kind: "settled", failure: undefined },
  ];
  return sendNowViolations(trace).map(({ subject }) => subject);
}

test("too_late is right behind a message that goes first only when a stopped one stands between them", () => {
  const queue = ["user-4", "user-3", "user-2"];
  expect(pressed({ queue, stopped: ["user-3"] })).toEqual([]);
  expect(pressed({ queue })).toEqual([TOO_LATE]);
  expect(pressed({ queue, withdrawn: ["user-3"] })).toEqual([TOO_LATE]);
});

test("too_late is wrong behind a stopped message when nothing that will run is ahead of it", () => {
  expect(pressed({ queue: ["user-3", "user-2"], stopped: ["user-3"] })).toEqual([TOO_LATE]);
  expect(pressed({ queue: ["user-4", "user-3", "user-2"], stopped: ["user-3", "user-4"] })).toEqual([
    TOO_LATE,
  ]);
});
