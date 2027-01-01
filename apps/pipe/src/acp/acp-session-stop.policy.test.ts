import { expect, test } from "bun:test";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { type StopVerdict, stopReplyOf } from "./acp-session-stop.policy.ts";

/*
 * What Desktop is told of a `stop_task`. Desktop shows every error as a lost connection, so an error is said only of a
 * Stop that could not be looked into, and `unsupported_request`, which tells any client that asking again cannot help,
 * only of a command another session holds.
 */

const LOOKED_INTO: readonly StopVerdict[] = [
  { owner: "command", outcome: "stopped" },
  { owner: "command", outcome: "pending" },
  { owner: "command", outcome: "none" },
  { owner: "command", outcome: "ambiguous" },
  { owner: "command", outcome: "unidentified" },
  { owner: "command", outcome: "unverified" },
  { owner: "command", outcome: "unversioned" },
  { owner: "command", outcome: "left" },
  { owner: "command", outcome: "asked" },
  { owner: "command", outcome: "interrupted" },
  { owner: "command", outcome: "waiting" },
  { owner: "subagent", outcome: "stopped" },
  { owner: "subagent", outcome: "pending" },
  { owner: "subagent", outcome: "waiting" },
  { owner: "subagent", outcome: "asked" },
  { owner: "subagent", outcome: "gone" },
  { owner: "owned_schedule", outcome: "stopped" },
  { owner: "native_schedule", outcome: "stopped" },
  { owner: "native_schedule", outcome: "asked" },
  { owner: "workflow", outcome: "stopped" },
  { owner: "workflow", outcome: "asked" },
  { owner: "none", outcome: "not_found" },
];

test("a Stop that was looked into is a success, whatever it came to", () => {
  for (const verdict of LOOKED_INTO) {
    const label = `${verdict.owner}: ${verdict.outcome}`;
    const reply = stopReplyOf("stop-1", verdict, "task-1");
    expect(reply.kind, label).toBe("ok");
    expect(reply.frame, label).toEqual({
      type: "control_response",
      response: { subtype: "success", response: {}, ...wireObject([["request_id", "stop-1"]]) },
    });
  }
});

test("a Stop that could not be looked into is an error that says why, and only a command another session holds is refused for good", () => {
  const rows = [
    { outcome: "malformed", kind: "error", code: {}, says: "task_id must be a string" },
    { outcome: "unread", kind: "error", code: {}, says: "task row-7 could not be looked up just now" },
    {
      outcome: "held_elsewhere",
      kind: "unsupported_request",
      code: wireObject([["error_code", "unsupported_request"]]),
      says: "task row-7 was started by another session of seatd-pipe",
    },
  ] as const;
  for (const { outcome, kind, code, says } of rows) {
    const reply = stopReplyOf("stop-1", { owner: "none", outcome }, "row-7");
    const response = recordField(reply.frame, "response");
    expect(reply.kind, outcome).toBe(kind);
    expect(response, outcome).toStrictEqual({
      subtype: "error",
      ...wireObject([["request_id", "stop-1"]]),
      ...code,
      error: expect.stringContaining(says),
    });
    expect(stringField(response, "error"), outcome).toStartWith("stop_task: ");
  }
});
