import { afterAll, expect, test } from "bun:test";
import { endOwned } from "../../acp/_acp-owned-processes.ts";
import { isJsonRecord } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { readJournal } from "../../adapters/sqlite/exchange.sqlite.ts";
import { directClient } from "../../stream/_direct-client.adapter.ts";
import type { OperationTranslator } from "../../stream/operation.types.ts";
import {
  desktopOperations,
  interactiveDesktopOperations,
} from "../../translators/desktop-operations.service.ts";
import { pickerObservation } from "./agy-picker-projection.policy.ts";

const requestId = "request_id";
const taskId = "task_id";
const selectedModel = "selected_model";
const toolName = "tool_name";
const toolUseId = "tool_use_id";
const agentId = "agent_id";
const serverName = "server_name";
afterAll(endOwned);

function attempts(path: string): unknown[] {
  return readJournal(path)
    .filter(isJsonRecord)
    .filter((entry) => entry.phase === "attempt")
    .map((entry) => entry.operation);
}

function translator(lines: string[]): OperationTranslator {
  return desktopOperations({ sessionId: "session", uuid: () => "unused" }, (line) => lines.push(line));
}

test("the request carries Desktop identity and only a native observation supplies the selection reply", async () => {
  const lines: string[] = [];
  const desktop = translator(lines);
  const frame = {
    type: "control_request",
    [requestId]: "request",
    request: { subtype: "set_model", model: "requested" },
  };
  const observed = await directClient([frame]);
  expect(observed.lines[0]?.response).toMatchObject({ [requestId]: "request" });
  const command = desktop.read(JSON.stringify(frame));
  expect(command).toEqual({ kind: "selectModel", id: "request", model: "requested" });
  expect(lines).toEqual([]);
  desktop.tell(pickerObservation("request", { model: "observed", effort: "high" }));
  expect(lines).toEqual([
    `${JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        [requestId]: "request",
        response: { [selectedModel]: "observed", effort: "high", source: "native_picker" },
      },
    })}\n`,
  ]);
});

test("task and callback payloads cannot overwrite envelope identity", async () => {
  const lines: string[] = [];
  const desktop = translator(lines);
  const frame = {
    type: "control_request",
    [requestId]: "read",
    request: { subtype: "get_task_output", [taskId]: "task" },
  };
  const observed = await directClient([frame]);
  expect(observed.lines[0]?.response).toMatchObject({ [requestId]: "read" });
  expect(desktop.read(JSON.stringify(frame))).toEqual({ kind: "taskOutput", id: "read", target: "task" });
  const input = { [requestId]: "nested", subtype: "other" };
  desktop.tell({ kind: "ask", id: "permission", call: "tool", name: "Read", input, child: "child" });
  desktop.tell({ kind: "toolRpc", id: "rpc", server: "files", message: input });
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    {
      type: "control_request",
      [requestId]: "permission",
      request: {
        subtype: "can_use_tool",
        [toolName]: "Read",
        [toolUseId]: "tool",
        input,
        [agentId]: "child",
      },
    },
    {
      type: "control_request",
      [requestId]: "rpc",
      request: { subtype: "mcp_message", [serverName]: "files", message: input },
    },
  ]);
});

test("all direct reads and addressed controls retain their original destinations", async () => {
  const messageId = "message_uuid";
  const controls = [
    { subtype: "get_binary_version" },
    { subtype: "get_context_usage" },
    { subtype: "get_hooks_listing" },
    { subtype: "get_settings" },
    { subtype: "get_status" },
    { subtype: "get_usage" },
    { subtype: "stop_task", [taskId]: "child" },
    { subtype: "cancel_async_message", [messageId]: "text" },
    { subtype: "update_queued_message", [messageId]: "text", priority: "next" },
  ];
  const frames = controls.map((request) => ({
    type: "control_request",
    [requestId]: request.subtype,
    request,
  }));
  const { path } = await directClient(frames);
  expect(attempts(path)).toEqual([
    "version",
    "context",
    "hooks",
    "settings",
    "status",
    "usage",
    "stopTask",
    "withdraw",
    "queueUpdate",
  ]);
  const desktop = translator([]);
  const addressed = frames.filter(({ request }) => messageId in request || taskId in request);
  expect(addressed.map((frame) => desktop.read(JSON.stringify(frame)))).toEqual([
    { kind: "stopTask", id: "stop_task", target: "child" },
    { kind: "withdraw", id: "cancel_async_message", target: "text" },
    { kind: "queueUpdate", id: "update_queued_message", target: "text", priority: "next" },
  ]);
});

test("ordinary, immediate, deferred and directed text keep their Desktop UUID and origin", async () => {
  const sendNow = "send_now";
  const options = [
    {},
    { priority: "now" },
    { priority: "next" },
    { priority: "later" },
    { priority: "next", [sendNow]: true },
    { priority: "next", origin: { kind: "peer", from: "other" } },
    { origin: { kind: "auto-continuation" } },
    { priority: "later", [sendNow]: true },
    { priority: "unknown" },
  ];
  const frames = options.map((extra, index) => ({
    type: "user",
    uuid: `message-${index}`,
    message: { role: "user", content: "same" },
    ...extra,
  }));
  const { path } = await directClient(frames);
  expect(attempts(path)).toEqual([
    "submit",
    "steer",
    "defer",
    "defer",
    "steer",
    "defer",
    "submit",
    "unmapped",
    "invalid",
  ]);
  const desktop = translator([]);
  const commands = frames.map((frame) => desktop.read(JSON.stringify(frame)));
  expect(commands.map(({ id }) => id)).toEqual(frames.map(({ uuid }) => uuid));
  expect(commands).toContainEqual({
    kind: "defer",
    id: "message-5",
    parts: ["same"],
    priority: "next",
    isInput: true,
    origin: "peer",
  });
  expect(commands).toContainEqual({
    kind: "submit",
    id: "message-6",
    parts: ["same"],
    origin: "auto-continuation",
  });
});

test("interactive diagnostics never invent a Desktop result or unsolicited notification", async () => {
  const frame = { type: "control_request", [requestId]: "address", request: { subtype: "get_status" } };
  const { lines } = await directClient([frame]);
  expect(lines[0]?.response).toMatchObject({ [requestId]: "address" });
  const output: JsonRecord[] = [];
  const endpoint = interactiveDesktopOperations({ sessionId: "session", uuid: () => "event" }, (line) =>
    output.push(JSON.parse(line)),
  );
  const { id } = endpoint.read(JSON.stringify(frame));
  endpoint.tell({ kind: "callbackIssue", id, reason: "review_blocked" });
  endpoint.tell({ kind: "unresolvedInput", id });
  endpoint.tell({ kind: "unavailable", id, isInput: true, reason: "review_cancelled" });
  endpoint.tell({ kind: "lost", id });
  expect(output).toEqual([]);
  endpoint.tell({ kind: "unavailable", id, reason: "io_error" });
  expect(output[0]).toMatchObject({
    type: "control_response",
    response: { subtype: "error", [requestId]: "address" },
  });
  endpoint.tell({ kind: "terminal", id, status: "failed", result: {} });
  const userId = "user_message_uuid";
  expect(output.filter(({ type }) => type === "result")).toMatchObject([
    { [userId]: "address", subtype: "error_during_execution" },
  ]);
});

test("native pending, pickup and owner read remain distinct from the Desktop request", async () => {
  const frame = { type: "user", uuid: "item", message: { role: "user", content: "fixture" } };
  const { path } = await directClient([frame]);
  expect(attempts(path)).toEqual(["submit"]);
  const output: JsonRecord[] = [];
  const endpoint = interactiveDesktopOperations({ sessionId: "session", uuid: () => "event" }, (line) =>
    output.push(JSON.parse(line)),
  );
  const { id } = endpoint.read(JSON.stringify(frame));
  endpoint.tell({ kind: "pendingInput", id, count: 1 });
  endpoint.tell({ kind: "pickup", id, step: 1 });
  endpoint.tell({ kind: "ownerRead", id, step: 1 });
  const commandId = "command_uuid";
  const sessionId = "session_id";
  expect(output.filter(({ type }) => type === "command_lifecycle")).toEqual(
    ["queued", "started", "started"].map((state) => ({
      type: "command_lifecycle",
      [commandId]: "item",
      state,
      [sessionId]: "session",
    })),
  );
});
