import { expect, test } from "bun:test";
import { answerLine, callLine, callOf, RPC_ID } from "./_pipe-start-lines.ts";
import { CHILD } from "./_pipe-start-scene.ts";
import { wireOf } from "./_pipe-start-wire.ts";
import {
  proposedTaskOf,
  startedSessionOf,
  toolAnswerOf,
  toolErrorLineOf,
  withAnswerNote,
} from "./pipe-start-call.policy.ts";

/*
 * Answering a program's `ccd_session` calls and reading Desktop's answers (32-pipe-seats.md section 2.1): how a refused
 * call is answered as Desktop answers a failed tool, what an answer says, the note added to it, and what it says was
 * started or proposed.
 */

test("a refused call is answered as Desktop answers a failed tool: an error result under the call's own ids", () => {
  const text = 'Unknown model "x". Available: "a".';
  const line = toolErrorLineOf(callOf({ model: "x" }), text);

  expect(JSON.parse(line)).toEqual({
    type: "control_response",
    response: {
      subtype: "success",
      ...wireOf([["request_id", "req-1"]]),
      response: wireOf([
        [
          "mcp_response",
          { jsonrpc: "2.0", id: RPC_ID, result: { isError: true, content: [{ type: "text", text }] } },
        ],
      ]),
    },
  });
  expect(toolAnswerOf(line)).toEqual({ requestId: "req-1", text, isError: true });
});

test("an answer's text is the first text it holds and it is no failure unless it says so", () => {
  const reply = {
    jsonrpc: "2.0",
    id: RPC_ID,
    result: {
      content: [
        { type: "image", data: "x" },
        { type: "text", text: "  Started session_id: local_x  " },
        { type: "text", text: "second" },
      ],
    },
  };

  const line = answerLine(reply);
  expect(toolAnswerOf(line)).toEqual({
    requestId: "req-1",
    text: "Started session_id: local_x",
    isError: false,
  });
  const noted = JSON.parse(withAnswerNote(line, "[a note]"));
  expect(noted.response.response.mcp_response.result.content).toEqual([
    { type: "image", data: "x" },
    { type: "text", text: "  Started session_id: local_x   [a note]" },
    { type: "text", text: "second" },
  ]);
  expect(noted.response.request_id).toBe("req-1");
  expect(noted.response.subtype).toBe("success");
});

test("only an addressed control response is an answer; without a text block no note can change it", () => {
  for (const [line, expected] of [
    ["not json", undefined],
    [callLine({}), undefined],
    [JSON.stringify({ type: "control_response", response: { subtype: "success" } }), undefined],
    // An addressed answer with no reply in it is a failure that says nothing.
    [
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", ...wireOf([["request_id", "req-1"]]) },
      }),
      { requestId: "req-1", text: "", isError: true },
    ],
    [
      answerLine({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "image", data: "x" }] } }),
      { requestId: "req-1", text: "", isError: false },
    ],
    [
      answerLine({ jsonrpc: "2.0", id: 1, result: { content: [] } }),
      { requestId: "req-1", text: "", isError: false },
    ],
    [
      answerLine({ jsonrpc: "2.0", id: 1, error: { code: 1, message: "bad" } }),
      { requestId: "req-1", text: "bad", isError: true },
    ],
  ] as const) {
    expect(toolAnswerOf(line), line).toEqual(expected);
    expect(withAnswerNote(line, "[note]"), line).toBe(line);
  }
});

test("only a local session id identifies a start, and only a task id identifies a proposal", () => {
  for (const [text, session, task] of [
    [`Started the session. session_id: ${CHILD}.`, CHILD, undefined],
    ["Proposed. task_id: task_1", undefined, "task_1"],
    ["session_id: remote_1", undefined, undefined],
    ["", undefined, undefined],
    ["Card shown. task_id: task_9f-2", undefined, "task_9f-2"],
    [`session_id: ${CHILD}`, CHILD, undefined],
    ["task_id: other_1", undefined, undefined],
  ] as const) {
    expect(startedSessionOf(text), text).toBe(session);
    expect(proposedTaskOf(text), text).toBe(task);
  }
});
