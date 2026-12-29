import { expect, test } from "bun:test";
import { callLine, callOf, SERVER } from "./_pipe-start-lines.ts";
import { NEON, OPUS, TITLE } from "./_pipe-start-scene.ts";
import { effortOfControlLine, isOfferTaken, startAskOf, toolCallOf } from "./pipe-start-call.policy.ts";

/*
 * Reading a program's `ccd_session` calls off the program's channel: which line is a `start_session` call, and what
 * it asks for.
 */
test("the start envelope carries the same addressing for direct, proposed and offered starts", () => {
  const byId = Object.fromEntries([
    ["proposal_id", "task_abc-1"],
    ["initiation", "user_asked"],
  ]);
  for (const [args, kind, model, title, effort, taskId] of [
    [{ title: TITLE, model: OPUS, effort: "high" }, "direct", OPUS, TITLE, "high", undefined],
    [{ model: "  ", effort: "", title: "\n" }, "direct", undefined, undefined, undefined, undefined],
    [
      { title: TITLE, initiation: "own_initiative", model: NEON },
      "proposal",
      NEON,
      TITLE,
      undefined,
      undefined,
    ],
    [{ title: TITLE, initiation: "offer", model: NEON }, "offer", NEON, TITLE, undefined, undefined],
    [byId, "proposalStart", undefined, undefined, undefined, "task_abc-1"],
  ] as const) {
    const call = callOf(args);
    expect(call, kind).toMatchObject({ requestId: "req-1", serverName: SERVER, tool: "start_session", args });
    expect(startAskOf(call.args), kind).toEqual({
      kind,
      model,
      title,
      effort,
      taskId,
      isLocal: true,
      isFresh: true,
    });
  }
});

test("a call that names no arguments has none", () => {
  const line = JSON.stringify({
    type: "control_request",
    ...Object.fromEntries([["request_id", "req-2"]]),
    request: {
      subtype: "mcp_message",
      ...Object.fromEntries([["server_name", SERVER]]),
      message: { method: "tools/call", params: { name: "list_sessions" } },
    },
  });

  expect(toolCallOf(line)).toMatchObject({ tool: "list_sessions", args: {} });
});

test("a line that is not a tools/call control_request carries no call", () => {
  const request = {
    subtype: "mcp_message",
    ...Object.fromEntries([["server_name", SERVER]]),
    message: { method: "tools/call" },
  };

  expect(toolCallOf("not json")).toBeUndefined();
  expect(toolCallOf("[1,2]")).toBeUndefined();
  expect(toolCallOf(callLine({}, { type: "control_response" }))).toBeUndefined();
  expect(toolCallOf(callLine({}).replace('"mcp_message"', '"can_use_tool"'))).toBeUndefined();
  expect(toolCallOf(callLine({}).replace('"tools/call"', '"tools/list"'))).toBeUndefined();
  expect(toolCallOf(callLine({}, Object.fromEntries([["request_id", ""]])))).toBeUndefined();
  expect(toolCallOf(callLine({}).replace('"server_name":"ccd_session",', ""))).toBeUndefined();
  expect(
    toolCallOf(
      JSON.stringify({ type: "control_request", ...Object.fromEntries([["request_id", "r"]]), request }),
    ),
  ).toBeUndefined();
  expect(toolCallOf('{"type":"assistant","message":{"content":[]}}')).toBeUndefined();
});
test("only a fresh local call targets a new launcher here", () => {
  expect(startAskOf({ target: "local" })).toMatchObject({ isLocal: true, isFresh: true });
  expect(startAskOf({ target: "remote" }).isLocal).toBe(false);
  expect(startAskOf({ host: "other-box" }).isLocal).toBe(false);
  expect(startAskOf({ environment: "env_1" }).isLocal).toBe(false);
  expect(startAskOf({ repository: "org/repo" }).isLocal).toBe(false);
  expect(startAskOf({ context: "fork" })).toMatchObject({ isFresh: false, isLocal: true });
  expect(startAskOf({ context: "fork", target: "remote" })).toMatchObject({ isFresh: false, isLocal: false });
});

function controlLineOf(request: Record<string, unknown>): string {
  return JSON.stringify({
    type: "control_request",
    ...Object.fromEntries([["request_id", "ctl-1"]]),
    request,
  });
}
test("only an apply_flag_settings control with an effort changes the level", () => {
  const line = controlLineOf({
    subtype: "apply_flag_settings",
    settings: Object.fromEntries([["effortLevel", " xhigh "]]),
  });

  expect(effortOfControlLine(line)).toBe("xhigh");
  const settingsOnly = controlLineOf({ subtype: "apply_flag_settings", settings: { model: OPUS } });
  const other = controlLineOf({
    subtype: "interrupt",
    settings: Object.fromEntries([["effortLevel", "low"]]),
  });
  const mention = JSON.stringify({ type: "user", text: "apply_flag_settings effortLevel low" });

  expect(effortOfControlLine(settingsOnly)).toBeUndefined();
  expect(effortOfControlLine(other)).toBeUndefined();
  expect(effortOfControlLine(mention)).toBeUndefined();
  expect(effortOfControlLine("not json apply_flag_settings")).toBeUndefined();
  expect(effortOfControlLine(callLine({}))).toBeUndefined();
});
test("only the successful new-session choice takes an offer", () => {
  expect(isOfferTaken('The user chose "New session". Opening it. session_id: local_x')).toBe(true);
  expect(isOfferTaken("The user declined.")).toBe(false);
  expect(isOfferTaken('The user chose "Fork". Done.')).toBe(false);
  expect(isOfferTaken('The user chose "New session", but it could not be started.')).toBe(false);
  expect(isOfferTaken("")).toBe(false);
});
