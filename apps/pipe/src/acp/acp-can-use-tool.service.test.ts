import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  ROSTER_SESSION_ID,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import type { AppliedMcpServer, OwnMcpServer } from "./acp-mcp-status.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Behavior tests for `can_use_tool` MCP provenance (`mcp_server`, `server_policy_ask_only`, `ask_only_false_cause`):
 * Desktop SDK servers carry `{ name, source: "sdk" }` with Desktop's canonical name (spaces intact) and
 * an independent ACP permission question is not a server-only ask, even outside plan mode. External
 * dynamic and user servers carry their own `source` without `server_policy_ask_only`; built-in tools carry none.
 */

const MODEL = "--model=claude-antigravity--gem-4-neon";

function permissionAsk(toolCall: JsonRecord): JsonRecord {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "session/request_permission",
    params: {
      sessionId: ROSTER_SESSION_ID,
      toolCall,
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    },
  };
}

async function captureCanUseTool(options: {
  readonly mode: string;
  readonly toolCall: JsonRecord;
  readonly sdkMcpServers?: readonly string[];
  readonly desktopServers?: JsonRecord;
  readonly ownMcpServers?: readonly OwnMcpServer[];
}): Promise<JsonRecord> {
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: [MODEL, `--permission-mode=${options.mode}`],
    agy,
    ownMcpServers: options.ownMcpServers ?? [],
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(
    controlLine(
      "init-1",
      wireObject([
        ["subtype", "initialize"],
        ["sdkMcpServers", options.sdkMcpServers?.slice()],
        ["mcpServers", options.desktopServers],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  agy.emit(permissionAsk(options.toolCall));
  await waitUntil(() =>
    harness.emitted.some((line) => stringField(recordField(line, "request"), "subtype") === "can_use_tool"),
  );
  const frame = harness.emitted.find(
    (line) => stringField(recordField(line, "request"), "subtype") === "can_use_tool",
  );
  const request = recordField(frame, "request");
  stdin.end();
  await running;
  if (request === undefined) {
    throw new Error("expected a can_use_tool control request");
  }
  return request;
}

test("a normal ACP question names the SDK server without claiming only Desktop policy asked", async () => {
  const direct = await captureCanUseTool({
    mode: "default",
    sdkMcpServers: ["Claude Browser"],
    toolCall: {
      toolCallId: "browser-1",
      name: "mcp_Claude_Browser_navigate",
      rawInput: { url: "https://example.test/" },
    },
  });
  expect(direct).toMatchObject(
    wireObject([
      ["tool_name", "mcp__Claude_Browser__navigate"],
      ["mcp_server", { name: "Claude Browser", source: "sdk" }],
      ["server_policy_ask_only", false],
    ]),
  );
  expect(direct).toHaveProperty("ask_only_false_cause", "other");

  const viaCatalogName = await captureCanUseTool({
    mode: "default",
    sdkMcpServers: ["Claude Browser"],
    toolCall: {
      toolCallId: "browser-2",
      name: "call_mcp_tool",
      rawInput: wireObject([
        ["ServerName", "Claude_Browser"],
        ["ToolName", "tabs_close"],
        ["Arguments", wireObject([["tabId", "tab-1"]])],
      ]),
    },
  });
  expect(viaCatalogName).toMatchObject(
    wireObject([
      ["tool_name", "mcp__Claude_Browser__tabs_close"],
      ["mcp_server", { name: "Claude Browser", source: "sdk" }],
      ["server_policy_ask_only", false],
    ]),
  );
  expect(viaCatalogName).toHaveProperty("ask_only_false_cause", "other");
});

test("SDK MCP tool calls in plan mode emit server_policy_ask_only: false with ask_only_false_cause", async () => {
  const request = await captureCanUseTool({
    mode: "plan",
    sdkMcpServers: ["ccd_session"],
    toolCall: {
      toolCallId: "plan-start",
      name: "call_mcp_tool",
      rawInput: wireObject([
        ["ServerName", "ccd_session"],
        ["ToolName", "start_session"],
        ["Arguments", { prompt: "Inspect" }],
      ]),
    },
  });
  expect(request).toMatchObject(
    wireObject([
      ["tool_name", "mcp__ccd_session__start_session"],
      ["mcp_server", { name: "ccd_session", source: "sdk" }],
      ["server_policy_ask_only", false],
      ["ask_only_false_cause", "other"],
    ]),
  );
});

test("external dynamic and user MCP servers emit their source without server_policy_ask_only", async () => {
  const external = await captureCanUseTool({
    mode: "default",
    desktopServers: wireObject([["qhttp", { type: "http", url: "https://mcp.example.test/q" }]]),
    toolCall: {
      toolCallId: "ext-1",
      name: "call_mcp_tool",
      rawInput: wireObject([
        ["ServerName", "qhttp"],
        ["ToolName", "query"],
        ["Arguments", {}],
      ]),
    },
  });
  expect(external).toMatchObject(wireObject([["mcp_server", { name: "qhttp", source: "dynamic" }]]));
  expect(external).not.toHaveProperty("server_policy_ask_only");
  expect(external).not.toHaveProperty("ask_only_false_cause");

  const own = await captureCanUseTool({
    mode: "default",
    ownMcpServers: [{ name: "qown", transport: "stdio", isDisabled: false }],
    toolCall: {
      toolCallId: "own-1",
      name: "call_mcp_tool",
      rawInput: wireObject([
        ["ServerName", "qown"],
        ["ToolName", "ping"],
        ["Arguments", {}],
      ]),
    },
  });
  expect(own).toMatchObject(wireObject([["mcp_server", { name: "qown", source: "user" }]]));
  expect(own).not.toHaveProperty("server_policy_ask_only");
  expect(own).not.toHaveProperty("ask_only_false_cause");
});

test("non-MCP tool calls omit mcp_server, server_policy_ask_only and ask_only_false_cause", async () => {
  const bash = await captureCanUseTool({
    mode: "default",
    sdkMcpServers: ["ccd_session"],
    toolCall: {
      toolCallId: "bash-1",
      kind: "execute",
      title: "Run ls",
      rawInput: { command: "ls" },
    },
  });
  expect(bash.tool_name).toBe("Bash");
  expect(bash).not.toHaveProperty("mcp_server");
  expect(bash).not.toHaveProperty("server_policy_ask_only");
  expect(bash).not.toHaveProperty("ask_only_false_cause");
});

test("exact server-name matches win over rewritten catalog-name matches across Desktop and own servers", () => {
  const appliedMcp: readonly AppliedMcpServer[] = [
    { name: "Claude Browser", status: "connected", scope: "dynamic", transport: "sdk" },
  ];
  const ownMcpServers: readonly OwnMcpServer[] = [
    { name: "Claude_Browser", transport: "stdio", isDisabled: false },
  ];
  const context = { appliedMcp, ownMcpServers, permissionMode: "default" };
  expect(canUseToolMcpMetadataOf("Claude_Browser", context)).toEqual({
    mcpServer: { name: "Claude_Browser", source: "user" },
  });
  expect(canUseToolMcpMetadataOf("Claude Browser", context)).toEqual({
    mcpServer: { name: "Claude Browser", source: "sdk" },
    isServerPolicyAskOnly: false,
    askOnlyFalseCause: "other",
  });
  expect(canUseToolMcpMetadataOf("unlisted", context)).toEqual({});
});

test("permissions use the same Desktop registration as status when agy names the same server", () => {
  const appliedMcp: readonly AppliedMcpServer[] = [
    { name: "Claude Browser", status: "connected", scope: "dynamic", transport: "sdk" },
    { name: "off", status: "disabled", scope: "dynamic", transport: "sdk" },
  ];
  const ownMcpServers: readonly OwnMcpServer[] = [
    { name: "Claude Browser", transport: "stdio", isDisabled: false },
    { name: "off", transport: "stdio", isDisabled: false },
  ];
  const context = { appliedMcp, ownMcpServers, permissionMode: "default" };
  for (const name of ["Claude Browser", "Claude_Browser"]) {
    expect(canUseToolMcpMetadataOf(name, context)).toEqual({
      mcpServer: { name: "Claude Browser", source: "sdk" },
      isServerPolicyAskOnly: false,
      askOnlyFalseCause: "other",
    });
  }
  expect(canUseToolMcpMetadataOf("off", context)).toEqual({});
});

test("a direct call with two possible catalog owners claims neither registration", async () => {
  const request = await captureCanUseTool({
    mode: "default",
    sdkMcpServers: ["a b", "a.b"],
    toolCall: { toolCallId: "ambiguous-1", name: "mcp_a_b_read", rawInput: {} },
  });
  expect(request).not.toHaveProperty("mcp_server");
  expect(request).not.toHaveProperty("server_policy_ask_only");
});

test("ambiguous catalog names and disabled servers cannot claim SDK policy", () => {
  const appliedMcp: readonly AppliedMcpServer[] = [
    { name: "a b", status: "connected", scope: "dynamic", transport: "sdk" },
    { name: "a.b", status: "connected", scope: "dynamic", transport: "stdio" },
    { name: "off", status: "disabled", scope: "dynamic", transport: "sdk" },
  ];
  const context = { appliedMcp, ownMcpServers: [], permissionMode: "bypassPermissions" };
  expect(canUseToolMcpMetadataOf("a_b", context)).toEqual({});
  expect(canUseToolMcpMetadataOf("off", context)).toEqual({});
});
