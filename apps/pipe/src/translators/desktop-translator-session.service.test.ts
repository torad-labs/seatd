import { expect, test } from "bun:test";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  findMcpRequestId,
  taskRowId,
} from "../acp/_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "../acp/_acp-fake-connection.ts";
import { createFakeSubagentWatch, createFakeWakeupWatch } from "../acp/_acp-fake-stores.ts";
import { barrier, END_TURN, update } from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AgentAnswer, JsonRecord, SdkMessageForwarder } from "../acp/acp.types.ts";
import { controlOk } from "../acp/acp-control-frames.policy.ts";
import { arrayField, recordField, wireObject } from "../acp/acp-json.policy.ts";
import { recordWireOf } from "../acp/acp-record-wire.service.ts";
import { runAcpSession } from "../acp/acp-session.service.ts";
import { compared } from "./_desktop-comparison.ts";
import { translatedDesktop } from "./_desktop-routes.ts";
import { ended, FIRST, MODEL, message, started } from "./_desktop-scenario.ts";

type Desktop = Awaited<ReturnType<typeof translatedDesktop>>;

async function ask(desktop: Desktop, id: string, request: JsonRecord): Promise<JsonRecord | undefined> {
  await desktop.say(controlLine(id, request));
  await waitUntil(() => findControlReply(desktop.shown, id) !== undefined, `reply to ${id}`);
  return recordField(findControlReply(desktop.shown, id), "response");
}

interface Session {
  readonly desktop: Desktop;
  readonly agy: FakeAgy;
  readonly prompt: PromiseWithResolvers<AgentAnswer>;
  readonly subagents: ReturnType<typeof createFakeSubagentWatch>;
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly forward: Promise<SdkMessageForwarder>;
}

/** A real recorded session and its adapter. Only the agent and its machine are stand-ins. */
async function withSession(scenario: (session: Session) => Promise<void>): Promise<void> {
  const desktop = await translatedDesktop();
  const stdin = createLineStream();
  desktop.stdin = stdin;
  const prompt = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "prompt") {
      return prompt.promise;
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
  const subagents = createFakeSubagentWatch();
  const wakeup = createFakeWakeupWatch();
  const forward = Promise.withResolvers<SdkMessageForwarder>();
  const harness = createSessionHarness({
    argv: [`--model=${MODEL}`],
    agy,
    subagentWatch: subagents.port,
    wakeupWatch: wakeup.port,
    onBridgeForward: forward.resolve,
  });
  const wire = recordWireOf({
    ...harness.deps,
    writeLine: (line: JsonRecord): void => desktop.receive(line),
  });
  const running = runAcpSession(wire.deps, wire.read(stdin.iterable));
  try {
    await scenario({ desktop, agy, prompt, subagents, wakeup, forward: forward.promise });
  } finally {
    prompt.resolve(END_TURN);
    stdin.end();
    await running;
    await desktop.gone();
  }
}

test("an image-only message arrives as the session's note of the image, not its data", async () => {
  const { told, fields, gaps } = await compared(async (route) => {
    const content = [{ type: "image", source: { type: "base64", data: "AQID" } }];
    await route.say({ type: "user", uuid: FIRST, message: { role: "user", content } });
    await waitUntil(() => route.scene.prompts.length === 1, "the attachment reached the agent");
    route.scene.prompts[0]?.resolve(END_TURN);
    await ended(route);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(JSON.stringify(told.translator)).toContain("attached an image");
  expect(JSON.stringify(told.translator)).not.toContain("AQID");
  expect(fields).toEqual([]);
  expect(gaps).toEqual([]);
});

test("agy is given each text, document and note of an attached file in order, and the instructions apart from them", async () => {
  await withSession(async ({ desktop, agy }) => {
    await ask(desktop, "init", { subtype: "initialize", systemPrompt: "Desktop instructions" });
    const image = wireObject([
      ["type", "base64"],
      ["media_type", "image/jpeg"],
      ["data", "AQID"],
    ]);
    const content = [
      { type: "text", text: "Look" },
      { type: "image", source: image },
      { type: "document", title: "Notes", source: { type: "text", data: "Some text" } },
      { type: "text", text: "Compare" },
      { type: "image", source: { type: "base64", data: "BAUG" } },
    ];
    await desktop.say({ type: "user", uuid: FIRST, message: { role: "user", content } });
    const given = (): JsonRecord | undefined => agy.calls.find(({ method }) => method === "prompt")?.params;
    await waitUntil(() => given() !== undefined, "the prompt");
    expect(arrayField(given(), "prompt")).toEqual([
      { type: "text", text: "Look" },
      { type: "text", text: expect.stringContaining("/attached/1.jpeg") },
      { type: "text", text: '\n[Attached document "Notes"]\nSome text\n' },
      { type: "text", text: "Compare" },
      { type: "text", text: expect.stringContaining("/attached/2.png") },
    ]);
    expect(agy.briefs.at(-1)).toContain("Desktop instructions");
    expect(desktop.shown.find((line) => line.isReplay)).toMatchObject({ uuid: FIRST, message: { content } });
  });
});

test("initialize, MCP status and SDK traffic belong to the session, not a synthetic server list", async () => {
  await withSession(async ({ desktop, agy, forward }) => {
    const opened = await ask(desktop, "open", {
      subtype: "initialize",
      sdkMcpServers: ["desk"],
      mcpServers: { local: { command: "not-for-the-status" } },
    });
    expect(opened?.subtype).toBe("success");
    expect(recordField(opened, "response")?.mcp_servers_applied).toBe(true);
    expect(desktop.shown.find((line) => line.subtype === "init")?.mcp_servers).toEqual([
      { name: "local", status: "pending" },
      { name: "desk", status: "pending" },
    ]);
    // agy connects Desktop's own servers with its first message.
    await desktop.say({ type: "user", uuid: FIRST, message: { role: "user", content: "Go" } });
    await waitUntil(() => agy.calls.some(({ method }) => method === "prompt"), "the prompt");
    const status = await ask(desktop, "read", { subtype: "mcp_status" });
    expect(recordField(status, "response")?.mcpServers).toMatchObject([
      { name: "local", status: "pending", config: { type: "stdio" } },
      { name: "desk", status: "connected" },
    ]);
    expect(JSON.stringify(status)).not.toContain("not-for-the-status");
    const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const pending = (await forward)("desk", rpc);
    await waitUntil(() => findMcpRequestId(desktop.shown) !== undefined, "the SDK request");
    const id = findMcpRequestId(desktop.shown) ?? "";
    expect(desktop.shown.find((line) => line.request_id === id)).toMatchObject({
      request: { subtype: "mcp_message", message: rpc },
    });
    const answer = { jsonrpc: "2.0", id: rpc.id, result: { tools: [] } };
    await desktop.say(controlOk(id, wireObject([["mcp_response", answer]])));
    expect(await pending).toEqual(answer);
    const changed = await ask(desktop, "remove", { subtype: "mcp_set_servers", servers: {} });
    expect(recordField(changed, "response")?.removed).toEqual(["local", "desk"]);
    const next = await ask(desktop, "read-next", { subtype: "mcp_status" });
    expect(recordField(next, "response")?.mcpServers).toEqual([]);
  });
});

test("a foreground command has its own visible row before it leaves a different task in the background", async () => {
  const { fields, gaps } = await compared(async (route) => {
    await started(route, "Run the build");
    const [agy] = route.scene.agys;
    const toolCallId = "command";
    update(agy, {
      sessionUpdate: "tool_call",
      toolCallId,
      kind: "execute",
      name: "run_command",
      title: "Build",
      status: "in_progress",
      rawInput: wireObject([["CommandLine", "build"]]),
    });
    await barrier(agy);
    await route.settled();
    const command = taskRowId(route.shown, toolCallId);
    update(agy, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "in_progress",
      title: "Building",
    });
    const task = "6f74b9d9-b638-4839-8f65-d4821ede77b8";
    const text = `Tool is running as a background task with task id: ${task}\nTask Description: build`;
    update(agy, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text } }],
    });
    await barrier(agy);
    route.scene.prompts[0]?.resolve(END_TURN);
    await ended(route);
    expect(taskRowId(route.shown, task)).not.toBe(command);
    expect(route.shown.find((line) => line.summary === "Building")?.task_id).toBe(command);
  });
  // The session names the task's row for the task and says which call it was left of. The translator tells Desktop
  // the row under that call, so Desktop keeps the one row it drew for the command; the task's name is not told.
  expect(fields).toEqual(["task_started: ~tool_use_id -of_tool_use_id"]);
  expect(gaps).toEqual([]);
});

const CHILD = "e4dc6e80-9057-4747-8077-a50771ba0b00";

async function startSubagent(agy: FakeAgy, call: string): Promise<void> {
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call",
      toolCallId: call,
      name: "invoke_subagent",
      title: "Research",
      kind: "other",
      rawInput: wireObject([
        ["Prompt", "Look"],
        ["Role", "Research"],
        ["TypeName", "research"],
      ]),
    }),
  );
  const text = `Created the following subagent:\n{"conversationId":"${CHILD}"}`;
  agy.emit(
    updateOf({
      sessionUpdate: "tool_call_update",
      toolCallId: call,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text } }],
    }),
  );
  await barrier(agy);
}

test("a subagent's progress and tool calls belong only to its row, even after the parent's answer", async () => {
  await withSession(async ({ desktop, agy, prompt, subagents, wakeup }) => {
    await ask(desktop, "open", { subtype: "initialize" });
    await desktop.say(message(FIRST, "Investigate"));
    await waitUntil(() => agy.calls.some(({ method }) => method === "prompt"), "agy prompted");
    const call = "child";
    await startSubagent(agy, call);
    prompt.resolve(END_TURN);
    await waitUntil(() => desktop.shown.some((line) => line.type === "result"), "the parent ended");
    const task = taskRowId(desktop.shown, call);
    const row = desktop.shown.find((line) => line.subtype === "task_started");
    expect(row?.description).toBe("Research");
    expect(row?.subagent_type).toBe("research");
    const tool = { name: "Read", title: "Read", input: { path: "notes" }, trackedTask: undefined };
    subagents.step(call, { summary: "Reading notes", toolCards: [tool] });
    await desktop.settled();
    const progress = desktop.shown.find((line) => line.summary === "Reading notes");
    expect(progress?.task_id).toBe(task);
    expect(progress?.tool_use_id).toBe(call);
    const child = desktop.shown.find((line) => line.parent_tool_use_id === call);
    if (child === undefined) {
      throw new Error("the subagent's tool call was not shown");
    }
    expect(child).toMatchObject({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Read", input: tool.input }] },
    });
    wakeup.emit({
      kind: "wakeup_message",
      sender: CHILD,
      taskId: undefined,
      status: "completed",
      summary: "Found notes",
    });
    await waitUntil(
      () => desktop.shown.some((line) => line.subtype === "task_notification"),
      "the child ended",
    );
    subagents.step(call, { summary: "late", toolCards: [tool] });
    await desktop.settled();
    const end = desktop.shown.find((line) => line.subtype === "task_notification");
    expect(end?.summary).toBe("Found notes");
    expect(end?.task_id).toBe(task);
    expect(desktop.shown.filter((line) => line.parent_tool_use_id === call)).toEqual([child]);
    expect(desktop.shown.filter((line) => line.type === "result")).toHaveLength(1);
  });
});
