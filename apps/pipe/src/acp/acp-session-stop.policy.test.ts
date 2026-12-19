import { expect, test } from "bun:test";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { type StopVerdict, stopDiagnosticOf, stopReplyOf } from "./acp-session-stop.policy.ts";

/*
 * What Desktop is told of a `stop_task`. Desktop ends the row on success and leaves it running on an error, so the
 * kind of reply is the whole of what a person sees; `unsupported_request` tells any client that asking again cannot
 * help, and is kept from every refusal a later Stop may not meet.
 */

const ENDED: readonly StopVerdict[] = [
  { owner: "command", outcome: "stopped" },
  { owner: "subagent", outcome: "stopped" },
  { owner: "owned_schedule", outcome: "stopped" },
];

/** What a stop that ended nothing must never be taken to say. */
const NOTHING_DONE = /nothing was stopped|was not stopped|no longer running/u;
/** Far more than a log line may carry of one id. */
const LONG = 200;
/** Room for the line's fixed words and two ids cut to a token each. */
const LINE_LIMIT = 260;

const NEVER: readonly StopVerdict[] = [
  { owner: "native_schedule", outcome: "uncancellable" },
  { owner: "command", outcome: "unverified" },
];

const NOT_NOW: readonly StopVerdict[] = [
  { owner: "command", outcome: "pending" },
  { owner: "command", outcome: "none" },
  { owner: "command", outcome: "ambiguous" },
  { owner: "command", outcome: "unidentified" },
  { owner: "subagent", outcome: "pending" },
  { owner: "subagent", outcome: "undelivered" },
  { owner: "subagent", outcome: "unnamed" },
  { owner: "subagent", outcome: "unsent" },
  { owner: "subagent", outcome: "gone" },
  { owner: "none", outcome: "not_found" },
  { owner: "none", outcome: "malformed" },
];

test.each(ENDED)("a $owner that has ended ($outcome) is the only thing answered as success", (verdict) => {
  const reply = stopReplyOf("stop-1", verdict, "task-1");
  expect(reply.kind).toBe("ok");
  expect(reply.frame).toEqual({
    type: "control_response",
    response: { subtype: "success", response: {}, ...wireObject([["request_id", "stop-1"]]) },
  });
});

test.each(NEVER)("a $owner no Stop can ever end ($outcome) is refused as unsupported", (verdict) => {
  const reply = stopReplyOf("stop-1", verdict, "task-1");
  const response = recordField(reply.frame, "response");
  expect(reply.kind).toBe("unsupported_request");
  expect(response).toMatchObject({
    subtype: "error",
    ...wireObject([
      ["request_id", "stop-1"],
      ["error_code", "unsupported_request"],
    ]),
  });
  expect(stringField(response, "error")).toStartWith("stop_task: ");
});

test.each(NOT_NOW)("a $owner a later Stop may yet end ($outcome) is refused with no code", (verdict) => {
  const reply = stopReplyOf("stop-1", verdict, "task-1");
  const response = recordField(reply.frame, "response");
  expect(reply.kind).toBe("error");
  expect(response).toMatchObject({ subtype: "error", ...wireObject([["request_id", "stop-1"]]) });
  expect(response).not.toHaveProperty("error_code");
  expect(stringField(response, "error")).toStartWith("stop_task: ");
});

/** Stops that were made, and not seen to take effect: a signal sent, a cancel `agy` read, a cancel it may yet read. */
const MADE: readonly StopVerdict[] = [
  { owner: "command", outcome: "pending" },
  { owner: "subagent", outcome: "pending" },
  { owner: "subagent", outcome: "undelivered" },
];

test.each(MADE)(
  "a $owner stop that was made and not seen to take effect ($outcome) says so, and never that nothing was done",
  (verdict) => {
    const said = stringField(
      recordField(stopReplyOf("stop-1", verdict, "task-1").frame, "response"),
      "error",
    );
    expect(said).toContain("stays listed until it ends");
    expect(said).not.toMatch(NOTHING_DONE);
  },
);

test("a pending Stop of a foreground call does not promise a background listing, and uncertain history claims no earlier stop", () => {
  const errorOf = (verdict: StopVerdict): string | undefined =>
    stringField(recordField(stopReplyOf("stop-1", verdict, "task-1").frame, "response"), "error");
  const foreground = errorOf({ owner: "command", outcome: "pending", isListed: false });
  expect(foreground).toBe(
    "stop_task: the command was sent SIGTERM and has not exited yet; " +
      "its end comes with the call's result, and seatd-pipe does not force it",
  );
  expect(foreground).not.toContain("listed");
  expect(errorOf({ owner: "command", outcome: "pending", isListed: true })).toContain(
    "stays listed until it ends",
  );
  expect(errorOf({ owner: "command", outcome: "pending", isRetired: true })).toContain(
    "its exit was not seen",
  );
  const uncertain = errorOf({ owner: "command", outcome: "uncertain" });
  expect(uncertain).toContain(
    "it is not known whether SIGTERM was sent to this command before, so nothing was sent now",
  );
  expect(uncertain).not.toContain("earlier stop");
  expect(uncertain).not.toContain("was begun");
});

test("a cancel agy had not taken says its delivery failed, never that agy was asked and has not confirmed", () => {
  const said = (outcome: "pending" | "undelivered"): string | undefined =>
    stringField(
      recordField(stopReplyOf("stop-1", { owner: "subagent", outcome }, "task-1").frame, "response"),
      "error",
    );
  expect(said("undelivered")).toContain("could not be delivered to agy in time");
  expect(said("undelivered")).not.toContain("was requested");
  expect(said("pending")).toContain("was requested and agy has not confirmed");
});

test("a refusal names the schedule to ask Gemini about, and the row Desktop named when there is no task", () => {
  const errorOf = (verdict: StopVerdict, named: string): string | undefined =>
    stringField(recordField(stopReplyOf("stop-1", verdict, named).frame, "response"), "error");
  expect(errorOf({ owner: "native_schedule", outcome: "uncancellable" }, "conv/task-9")).toBe(
    "stop_task: Ask Gemini to stop schedule conv/task-9; Seatd has no direct cancel for this agy schedule.",
  );
  expect(errorOf({ owner: "none", outcome: "not_found" }, "row-7")).toBe("stop_task: no running task row-7");
});

test("the log line links the request, the connection, the task, its owner and what came of it", () => {
  expect(
    stopDiagnosticOf({
      event: "answered",
      requestId: "stop-1",
      generation: "00000000000000000000000000000000.2",
      taskId: "conv-1/task-7",
      owner: "command",
      outcome: "pending",
      reply: "error",
    }),
  ).toBe(
    "seatd-pipe: stop_task answered (request=stop-1 generation=00000000000000000000000000000000.2 task=conv-1/task-7 owner=command outcome=pending reply=error)",
  );
  expect(
    stopDiagnosticOf({
      event: "settled",
      requestId: "stop-1",
      generation: undefined,
      taskId: undefined,
      owner: "subagent",
      outcome: "told_ended",
    }),
  ).toBe(
    "seatd-pipe: stop_task settled (request=stop-1 generation=unknown task=none owner=subagent outcome=told_ended)",
  );
});

test("an id is logged as one short token, so nothing it carries reads as a line or a field of its own", () => {
  const line = stopDiagnosticOf({
    event: "answered",
    requestId: `stop 1\nseatd-pipe: forged (owner=${"x".repeat(LONG)})`,
    generation: "00000000000000000000000000000000.1",
    taskId: "rm -rf $HOME; echo 'done'",
    owner: "none",
    outcome: "not_found",
    reply: "error",
  });
  expect(line).not.toContain("\n");
  expect(line.split(" ").filter((field) => field.startsWith("owner="))).toEqual(["owner=none"]);
  expect(line).toContain("task=rm_-rf__HOME__echo__done_ ");
  expect(line.length).toBeLessThan(LINE_LIMIT);
});
