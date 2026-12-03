import { expect, test } from "bun:test";
import { callLine, callOf, RPC_ID, SERVER } from "./_pipe-start-lines.ts";
import { FABLE, NEON, OPUS, TITLE } from "./_pipe-start-scene.ts";
import { wireOf } from "./_pipe-start-wire.ts";
import { startAskOf, toolCallOf, withModelArgument } from "./pipe-start-call.policy.ts";

/*
 * Reading a program's `ccd_session` calls off the program's channel (32-pipe-seats.md section 2.1): which line is a
 * `start_session` call, what it asks for, and the call asked again for another model.
 */

test("a control_request that is an mcp_message tools/call is a call, with its ids, tool and arguments", () => {
  const call = toolCallOf(callLine({ title: TITLE, model: FABLE }));

  expect(call).toMatchObject({
    requestId: "req-1",
    serverName: SERVER,
    tool: "start_session",
    args: { title: TITLE, model: FABLE },
  });
});

test("a call that names no arguments has none", () => {
  const line = JSON.stringify({
    type: "control_request",
    ...wireOf([["request_id", "req-2"]]),
    request: {
      subtype: "mcp_message",
      ...wireOf([["server_name", SERVER]]),
      message: { method: "tools/call", params: { name: "list_sessions" } },
    },
  });

  expect(toolCallOf(line)).toMatchObject({ tool: "list_sessions", args: {} });
});

test("a line that is not a tools/call control_request carries no call", () => {
  const request = {
    subtype: "mcp_message",
    ...wireOf([["server_name", SERVER]]),
    message: { method: "tools/call" },
  };

  expect(toolCallOf("not json")).toBeUndefined();
  expect(toolCallOf("[1,2]")).toBeUndefined();
  expect(toolCallOf(callLine({}, { type: "control_response" }))).toBeUndefined();
  expect(toolCallOf(callLine({}).replace('"mcp_message"', '"can_use_tool"'))).toBeUndefined();
  expect(toolCallOf(callLine({}).replace('"tools/call"', '"tools/list"'))).toBeUndefined();
  expect(toolCallOf(callLine({}, wireOf([["request_id", ""]])))).toBeUndefined();
  expect(toolCallOf(callLine({}).replace('"server_name":"ccd_session",', ""))).toBeUndefined();
  expect(
    toolCallOf(JSON.stringify({ type: "control_request", ...wireOf([["request_id", "r"]]), request })),
  ).toBeUndefined();
  expect(toolCallOf('{"type":"assistant","message":{"content":[]}}')).toBeUndefined();
});

test("a direct call asks to start a fresh local session now, naming its model, effort and title", () => {
  expect(startAskOf({ title: TITLE, model: OPUS, effort: "high" })).toEqual({
    kind: "direct",
    model: OPUS,
    effort: "high",
    title: TITLE,
    taskId: undefined,
    isLocalFresh: true,
  });
});

test("an own_initiative call is a proposal card and a call with a proposal_id starts a card by its id", () => {
  expect(startAskOf({ title: TITLE, initiation: "own_initiative", model: NEON })).toMatchObject({
    kind: "proposal",
    model: NEON,
    taskId: undefined,
  });
  expect(
    startAskOf(
      wireOf([
        ["proposal_id", "task_abc-1"],
        ["initiation", "user_asked"],
      ]),
    ),
  ).toMatchObject({
    kind: "proposalStart",
    taskId: "task_abc-1",
  });
});

test("an offer call asks on a card first and starts the session with a second call", () => {
  expect(startAskOf({ title: TITLE, initiation: "offer", model: NEON })).toMatchObject({
    kind: "offer",
    model: NEON,
    taskId: undefined,
    isLocalFresh: true,
  });
});

test("a call that forks, targets another place or names a host is not a fresh session on this machine", () => {
  expect(startAskOf({ target: "local" }).isLocalFresh).toBe(true);
  expect(startAskOf({ context: "fork" }).isLocalFresh).toBe(false);
  expect(startAskOf({ target: "remote" }).isLocalFresh).toBe(false);
  expect(startAskOf({ host: "other-box" }).isLocalFresh).toBe(false);
  expect(startAskOf({ environment: "env_1" }).isLocalFresh).toBe(false);
  expect(startAskOf({ repository: "org/repo" }).isLocalFresh).toBe(false);
});

test("blank model, effort and title are not asked for", () => {
  expect(startAskOf({ model: "  ", effort: "", title: "\n" })).toMatchObject({
    model: undefined,
    effort: undefined,
    title: undefined,
  });
});

test("a call asked again for another model changes only the model", () => {
  const call = callOf({ title: TITLE, model: "gem-4-neon", effort: "high", initiation: "user_asked" });
  const changed = toolCallOf(withModelArgument(call, NEON));

  expect(changed).toMatchObject({
    requestId: "req-1",
    serverName: SERVER,
    tool: "start_session",
    args: { title: TITLE, model: NEON, effort: "high", initiation: "user_asked" },
  });
  expect(changed?.frame.request).toEqual({
    subtype: "mcp_message",
    ...wireOf([["server_name", SERVER]]),
    message: {
      jsonrpc: "2.0",
      id: RPC_ID,
      method: "tools/call",
      params: { name: "start_session", arguments: { ...call.args, model: NEON } },
    },
  });
});

test("a call that named no model is given the one asked", () => {
  const changed = toolCallOf(withModelArgument(callOf({ title: TITLE }), OPUS));

  expect(changed?.args).toEqual({ title: TITLE, model: OPUS });
});
