import { expect, test } from "bun:test";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { answer, withdrawal } from "./_acp-model-trace-lines.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { PressQueue } from "./acp-send-now.types.ts";

/*
 * The Send now checker on a message behind one a Stop reached: the stopped message's result comes before any message
 * sent now, so nothing passes it, and `too_late` is right only while a message that will run stands ahead of it. One
 * Desktop asked to withdraw runs unless Desktop was told it was withdrawn.
 */

const TOO_LATE = "it was answered too late while it was the next message to run";

/** `user-1` runs and the others wait as `atPress` says when Send now on `user-2` is answered `too_late`. */
function pressed(atPress: Partial<PressQueue>, before: readonly TraceEvent[] = []): readonly string[] {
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
    ...before,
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

test("too_late is right behind a message whose withdrawal was refused, which still runs, and wrong behind one withdrawn", () => {
  const atPress = { queue: ["user-4", "user-3", "user-2"], stopped: ["user-3"] };
  const granted = withdrawal("d-0", "user-4");
  const [asked] = granted;
  const [askedAgain] = withdrawal("d-9", "user-4");
  if (asked === undefined || askedAgain === undefined) {
    throw new Error("a withdrawal begins with its request");
  }
  expect(pressed(atPress, [asked, answer("d-0", { cancelled: false })])).toEqual([]);
  expect(pressed(atPress, granted)).toEqual([TOO_LATE]);
  // Asked for again once it is gone, it is refused as nothing is left to withdraw.
  const again = [askedAgain, answer("d-9", { cancelled: false })];
  expect(pressed(atPress, [...granted, ...again])).toEqual([TOO_LATE]);
});
