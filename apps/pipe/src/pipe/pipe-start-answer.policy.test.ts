import { expect, test } from "bun:test";
import { answerLine, callLine, callOf, RPC_ID } from "./_pipe-start-lines.ts";
import { CHILD } from "./_pipe-start-scene.ts";
import { wireOf } from "./_pipe-start-wire.ts";
import {
  answerOfReply,
  proposedTaskOf,
  startedSessionOf,
  toolAnswerOf,
  toolErrorLineOf,
  waitingCardOf,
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
});

test("the answer to a refused call reads back as a failure saying why", () => {
  const text = "No such model.";

  expect(toolAnswerOf(toolErrorLineOf(callOf({}), text))).toEqual({
    requestId: "req-1",
    text,
    isError: true,
  });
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

  expect(toolAnswerOf(answerLine(reply))).toEqual({
    requestId: "req-1",
    text: "Started session_id: local_x",
    isError: false,
  });
});

test("an answer is a failure when its result says isError and when it is a JSON-RPC error, which gives its message", () => {
  const failed = {
    jsonrpc: "2.0",
    id: 1,
    result: { isError: true, content: [{ type: "text", text: "Nope" }] },
  };
  const rpcError = { jsonrpc: "2.0", id: 1, error: { code: -32_602, message: "No such session" } };

  expect(answerOfReply(failed)).toEqual({ text: "Nope", isError: true });
  expect(answerOfReply(rpcError)).toEqual({ text: "No such session", isError: true });
  expect(toolAnswerOf(answerLine(rpcError))).toEqual({
    requestId: "req-1",
    text: "No such session",
    isError: true,
  });
});

test("no answer at all is a failure that says nothing", () => {
  expect(answerOfReply(undefined)).toEqual({ text: "", isError: true });
});

test("a line that is not a control_response with a request id is no answer", () => {
  expect(toolAnswerOf("not json")).toBeUndefined();
  expect(toolAnswerOf(callLine({}))).toBeUndefined();
  expect(toolAnswerOf(JSON.stringify({ type: "control_response", response: { subtype: "success" } }))).toBe(
    undefined,
  );
});

test("a note is added to the first text an answer holds and to no other", () => {
  const reply = {
    jsonrpc: "2.0",
    id: RPC_ID,
    result: {
      content: [
        { type: "image", data: "x" },
        { type: "text", text: "Started." },
        { type: "text", text: "Second." },
      ],
    },
  };
  const noted = JSON.parse(withAnswerNote(answerLine(reply), "[a note]"));

  expect(noted.response.response.mcp_response.result.content).toEqual([
    { type: "image", data: "x" },
    { type: "text", text: "Started. [a note]" },
    { type: "text", text: "Second." },
  ]);
  expect(noted.response.request_id).toBe("req-1");
  expect(noted.response.subtype).toBe("success");
});

test("an answer that says nothing in text is returned as it was, and so is a line that is no answer", () => {
  const imageOnly = answerLine({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "image", data: "x" }] },
  });
  const empty = answerLine({ jsonrpc: "2.0", id: 1, result: { content: [] } });
  const rpcError = answerLine({ jsonrpc: "2.0", id: 1, error: { code: 1, message: "bad" } });

  expect(withAnswerNote(imageOnly, "[note]")).toBe(imageOnly);
  expect(withAnswerNote(empty, "[note]")).toBe(empty);
  expect(withAnswerNote(rpcError, "[note]")).toBe(rpcError);
  expect(withAnswerNote("not json", "[note]")).toBe("not json");
});

test("the session a start answer says it started is the local_ id it names", () => {
  expect(startedSessionOf(`Started the session. session_id: ${CHILD}.`)).toBe(CHILD);
  expect(startedSessionOf("Proposed. task_id: task_1")).toBeUndefined();
  expect(startedSessionOf("session_id: remote_1")).toBeUndefined();
  expect(startedSessionOf("")).toBeUndefined();
});

test("the card a start answer says it proposed is the task_ id it names", () => {
  expect(proposedTaskOf("Card shown. task_id: task_9f-2")).toBe("task_9f-2");
  expect(proposedTaskOf(`session_id: ${CHILD}`)).toBeUndefined();
  expect(proposedTaskOf("task_id: other_1")).toBeUndefined();
});

test("a proposal's answer leaves the card it names waiting for a session that starts later", () => {
  expect(waitingCardOf("proposal", "Card shown. task_id: task_9f-2")).toBe("task_9f-2");
  expect(waitingCardOf("proposal", "Card shown.")).toBeUndefined();
});

test("an accepted offer's answer leaves the card it says to start by waiting", () => {
  expect(waitingCardOf("offer", 'Accepted: call start_session again with proposal_id "task_7c-1".')).toBe(
    "task_7c-1",
  );
});

test("an offer the user declined, and a start that shows no card, leave no card waiting", () => {
  expect(waitingCardOf("offer", "The user declined.")).toBeUndefined();
  expect(waitingCardOf("offer", "Offered. task_id: task_7c-1")).toBeUndefined();
  expect(
    waitingCardOf("direct", `session_id: ${CHILD} task_id: task_1 proposal_id "task_1"`),
  ).toBeUndefined();
  expect(waitingCardOf("proposalStart", 'proposal_id "task_1"')).toBeUndefined();
});
