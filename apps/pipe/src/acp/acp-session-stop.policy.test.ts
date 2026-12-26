import { expect, test } from "bun:test";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { type StopVerdict, stopDiagnosticOf, stopReplyOf } from "./acp-session-stop.policy.ts";

/*
 * What Desktop is told of a `stop_task`. Desktop ends the row on success and on an error says that the stop failed, so
 * the kind of reply is the whole of what a person sees; `unsupported_request` tells any client that asking again cannot
 * help, and only a command another session holds is answered so.
 */

const ENDED: readonly StopVerdict[] = [
  { owner: "command", outcome: "stopped" },
  { owner: "subagent", outcome: "stopped" },
  { owner: "owned_schedule", outcome: "stopped" },
  { owner: "native_schedule", outcome: "stopped" },
  { owner: "workflow", outcome: "stopped" },
];

/** A subagent's stop is carried out however far it got, or the person is asked: nothing of it failed. */
const CARRIED_OUT: readonly StopVerdict[] = [
  { owner: "subagent", outcome: "pending" },
  { owner: "subagent", outcome: "waiting" },
  { owner: "subagent", outcome: "asked" },
  { owner: "subagent", outcome: "gone" },
];

/** The person chose what becomes of the command, or is still being asked: nothing failed. */
const DECIDED: readonly StopVerdict[] = [
  { owner: "command", outcome: "left", isChosen: true },
  { owner: "command", outcome: "asked", isChosen: true },
  { owner: "command", outcome: "interrupted", isChosen: true },
  { owner: "command", outcome: "pending", isChosen: true },
  { owner: "command", outcome: "none", isChosen: true },
  { owner: "command", outcome: "waiting" },
];

/** What a stop that ended nothing must never be taken to say. */
const NOTHING_DONE = /nothing was stopped|was not stopped|no longer running/u;
/** Far more than a log line may carry of one id. */
const LONG = 200;
/** Room for the line's fixed words and two ids cut to a token each. */
const LINE_LIMIT = 260;

const NEVER: readonly StopVerdict[] = [{ owner: "none", outcome: "held_elsewhere" }];

const NOT_NOW: readonly StopVerdict[] = [
  { owner: "command", outcome: "uncertain" },
  { owner: "command", outcome: "none" },
  { owner: "command", outcome: "ambiguous" },
  { owner: "command", outcome: "unidentified" },
  { owner: "command", outcome: "unverified" },
  { owner: "command", outcome: "unversioned" },
  { owner: "native_schedule", outcome: "asked" },
  { owner: "workflow", outcome: "asked" },
  { owner: "none", outcome: "not_found" },
  { owner: "none", outcome: "malformed" },
  { owner: "none", outcome: "unread" },
];

test("a confirmed stop is a success, and so is a subagent's that is being carried out and a command's the person decides", () => {
  for (const verdict of [...ENDED, ...CARRIED_OUT, ...DECIDED]) {
    const reply = stopReplyOf("stop-1", verdict, "task-1");
    expect(reply.kind, verdict.owner).toBe("ok");
    expect(reply.frame, verdict.owner).toEqual({
      type: "control_response",
      response: { subtype: "success", response: {}, ...wireObject([["request_id", "stop-1"]]) },
    });
  }
});

test("only a command another session holds is refused for good; every refusal names the request and leaves the row open", () => {
  const verdicts = [
    ...NEVER.map((verdict) => ({
      verdict,
      kind: "unsupported_request" as const,
      code: wireObject([["error_code", "unsupported_request"]]),
    })),
    ...NOT_NOW.map((verdict) => ({ verdict, kind: "error" as const, code: {} })),
  ];
  for (const { verdict, kind, code } of verdicts) {
    const label = `${verdict.owner}: ${verdict.outcome}`;
    const reply = stopReplyOf("stop-1", verdict, "task-1");
    const response = recordField(reply.frame, "response");
    expect(reply.kind, label).toBe(kind);
    expect(response, label).toStrictEqual({
      subtype: "error",
      ...wireObject([["request_id", "stop-1"]]),
      ...code,
      error: expect.any(String),
    });
    expect(stringField(response, "error"), label).toStartWith("stop_task: ");
  }
});

test("a pending stop of a command says what was asked, without claiming an end", () => {
  const pending =
    "the command was asked to end and has not exited yet; press Stop again to choose what happens to it";
  const reply = stopReplyOf("stop-1", { owner: "command", outcome: "pending" }, "task-1");
  expect(reply).toStrictEqual({
    kind: "error",
    frame: {
      type: "control_response",
      response: {
        subtype: "error",
        error: `stop_task: ${pending}`,
        ...wireObject([["request_id", "stop-1"]]),
      },
    },
  });
  expect(stringField(recordField(reply.frame, "response"), "error")).not.toMatch(NOTHING_DONE);
});

test("the refusal names the actual task and only the outcome known to its owner", () => {
  const rows: readonly [StopVerdict, string, string][] = [
    [
      { owner: "command", outcome: "pending", isRetired: true },
      "task-1",
      "the command was asked to end, and its exit was not seen",
    ],
    [
      { owner: "command", outcome: "uncertain" },
      "task-1",
      "it is not known whether this command was asked to end before, so nothing was sent now; press Stop again to choose what happens to it",
    ],
    [
      { owner: "native_schedule", outcome: "asked" },
      "conv/task-9",
      "Gemini was asked to end it, and it stays listed until it has ended",
    ],
    [{ owner: "none", outcome: "not_found" }, "row-7", "no running task row-7"],
  ];
  for (const [verdict, named, words] of rows) {
    const reply = stopReplyOf("stop-1", verdict, named);
    expect(stringField(recordField(reply.frame, "response"), "error"), JSON.stringify(verdict)).toBe(
      `stop_task: ${words}`,
    );
  }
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
