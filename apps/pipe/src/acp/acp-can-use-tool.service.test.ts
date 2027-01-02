import { expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { askOf, createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import type { AppliedMcpServer, OwnMcpServer } from "./acp-mcp-status.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Behavior tests for `can_use_tool` MCP provenance (`mcp_server`, `server_policy_ask_only`, `ask_only_false_cause`):
 * Desktop SDK servers carry `{ name, source: "sdk" }` with Desktop's canonical name (spaces intact) and
 * `agy`'s own question for leave is not a server-only ask, even outside plan mode. External
 * dynamic and user servers carry their own `source` without `server_policy_ask_only`; built-in tools carry none.
 */

const MODEL = "--model=claude-antigravity--gem-4-neon";
const OWN_BROWSER: OwnMcpServer = { name: "Claude Browser", transport: "stdio", isDisabled: false };

async function captureCanUseTool(options: {
  readonly mode: string;
  readonly calls: readonly JsonRecord[];
  readonly sdkMcpServers?: readonly string[];
  readonly desktopServers?: JsonRecord;
  readonly ownMcpServers?: readonly OwnMcpServer[];
}): Promise<JsonRecord[]> {
  const agy = createFakeAgy((method) => {
    if (method === "open") {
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
  const cards = (): JsonRecord[] =>
    harness.emitted.flatMap((line) => {
      const request = recordField(line, "request");
      if (request?.subtype === "can_use_tool") {
        return [request];
      }
      return [];
    });
  for (const [at, call] of options.calls.entries()) {
    agy.emit(askOf(call));
    await waitUntil(() => cards().length > at, String(call.toolCallId));
  }
  stdin.end();
  await running;
  return cards();
}

function mcpCall(toolCallId: string, server: string, tool: string, args: JsonRecord): JsonRecord {
  return {
    toolCallId,
    name: "call_mcp_tool",
    rawInput: wireObject([
      ["ServerName", server],
      ["ToolName", tool],
      ["Arguments", args],
    ]),
  };
}

test("each permission card carries only its own server's origin; independent SDK asks are never policy-only", async () => {
  const direct = {
    toolCallId: "browser-1",
    name: "mcp_Claude_Browser_navigate",
    rawInput: { url: "https://example.test/" },
  };
  const bash = { toolCallId: "bash-1", kind: "execute", title: "Run ls", rawInput: { command: "ls" } };
  const ambiguous = { toolCallId: "ambiguous-1", name: "mcp_a_b_read", rawInput: {} };
  const rows = [
    [direct, "mcp__Claude_Browser__navigate", "Claude Browser", "sdk"],
    [
      mcpCall("browser-2", "Claude_Browser", "tabs_close", { tabId: "tab-1" }),
      "mcp__Claude_Browser__tabs_close",
      "Claude Browser",
      "sdk",
    ],
    [mcpCall("ext-1", "qhttp", "query", {}), "mcp__qhttp__query", "qhttp", "dynamic"],
    [mcpCall("own-1", "qown", "ping", {}), "mcp__qown__ping", "qown", "user"],
    [bash, "Bash", undefined, undefined],
    [ambiguous, "mcp__a_b__read", undefined, undefined],
  ] as const;
  const cards = await captureCanUseTool({
    mode: "default",
    sdkMcpServers: ["Claude Browser", "ccd_session", "a b", "a.b"],
    desktopServers: wireObject([["qhttp", { type: "http", url: "https://mcp.example.test/q" }]]),
    ownMcpServers: [{ name: "qown", transport: "stdio", isDisabled: false }],
    calls: rows.map(([call]) => call),
  });
  expect(cards).toHaveLength(rows.length);
  for (const [at, [call, tool, name, source]] of rows.entries()) {
    const card = cards[at];
    const label = String(call.toolCallId);
    const expected = wireObject([
      ["tool_name", tool],
      ["mcp_server", name && source && { name, source }],
    ]);
    const metadata = Object.fromEntries(
      Object.entries(card ?? {}).filter(([key]) =>
        ["tool_name", "mcp_server", "server_policy_ask_only", "ask_only_false_cause"].includes(key),
      ),
    );
    expect(metadata, label).toStrictEqual({
      ...expected,
      ...(source === "sdk" &&
        wireObject([
          ["server_policy_ask_only", false],
          ["ask_only_false_cause", "other"],
        ])),
    });
  }
});

test("permissions name the Desktop registration status does, and an exact server name before a rewritten one", () => {
  const appliedMcp: readonly AppliedMcpServer[] = [
    { name: "Claude Browser", status: "connected", scope: "dynamic", transport: "sdk" },
    { name: "off", status: "disabled", scope: "dynamic", transport: "sdk" },
  ];
  const ownMcpServers: readonly OwnMcpServer[] = [
    OWN_BROWSER,
    { name: "off", transport: "stdio", isDisabled: false },
  ];
  const context = { appliedMcp, ownMcpServers, permissionMode: "default" };
  for (const name of ["Claude Browser", "Claude_Browser"]) {
    expect(canUseToolMcpMetadataOf(name, context), name).toEqual({
      mcpServer: { name: "Claude Browser", source: "sdk" },
      isServerPolicyAskOnly: false,
      askOnlyFalseCause: "other",
    });
  }
  expect(canUseToolMcpMetadataOf("off", context)).toEqual({});
  // The person's own server bears the very name Desktop's is rewritten to.
  const beside = { ...context, ownMcpServers: [{ ...OWN_BROWSER, name: "Claude_Browser" }] };
  expect(canUseToolMcpMetadataOf("Claude_Browser", beside)).toEqual({
    mcpServer: { name: "Claude_Browser", source: "user" },
  });
  expect(canUseToolMcpMetadataOf("Claude Browser", beside)).toMatchObject({
    mcpServer: { name: "Claude Browser", source: "sdk" },
  });
  expect(canUseToolMcpMetadataOf("unlisted", beside)).toEqual({});
});
