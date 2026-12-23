import { expect, test } from "bun:test";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Desktop's Connectors across a session's life on `seatd-pipe --agy`: with no `agy` live, because it never opened or
 * died, every server Desktop and `agy`'s own config name is listed, failed with why unless it is off; and what a
 * running `agy` holds of a relayed server survives `mcp_reconnect` and a removal followed by the server's return,
 * which `agy` 1.5.15 answers without initializing or listing it again (probed November 24, 2026).
 */

const AFTER_OPEN_MS = 1_700_000_100_000;
const DESKTOP_SERVERS = wireObject([
  ["qhttp", { type: "http", url: "https://mcp.example.test/q" }],
  ["qstdio", { type: "stdio", command: "/opt/qserver", args: [], env: {} }],
]);
const QDESK_MANIFEST = {
  initializeResult: { serverInfo: { name: "qdesk", version: "2.1.0" } },
  toolsListResult: { tools: [{ name: "show_pane", description: "Shows a pane" }] },
};
const OWN_SERVERS = [
  { name: "qown", transport: "http", isDisabled: false },
  { name: "qoff", transport: "http", isDisabled: true },
] as const;

const UNREACHED = [
  ["qhttp", "dynamic", "failed"],
  ["qstdio", "dynamic", "failed"],
  ["qdesk", "dynamic", "failed"],
  ["qown", "user", "failed"],
  ["qoff", "user", "disabled"],
];

type AgyFate = "refuses" | "dies";

async function statusRows(
  harness: SessionHarness,
  stdin: ReturnType<typeof createLineStream>,
  id: string,
): Promise<readonly JsonRecord[]> {
  stdin.push(controlLine(id, { subtype: "mcp_status" }));
  await waitUntil(() => findControlReply(harness.emitted, id) !== undefined);
  const body = recordField(recordField(findControlReply(harness.emitted, id), "response"), "response");
  return arrayField(body, "mcpServers").filter(isJsonRecord);
}

async function lifecycleScene(fate: AgyFate): Promise<{
  readonly live: readonly JsonRecord[];
  readonly rows: readonly JsonRecord[];
}> {
  const agy = createFakeAgy((method) => {
    if (method === "open" && fate === "refuses") {
      return { kind: "refused", message: "quota exhausted" };
    }
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
  const harness = createSessionHarness({
    argv: [],
    agy,
    agyCatalog: ["qstdio", "qhttp"].map((name) => ({
      name,
      writtenAtMs: AFTER_OPEN_MS,
      tools: [{ name: "qtool", bytes: 10 }],
    })),
    ownMcpServers: OWN_SERVERS,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      mcpServers: DESKTOP_SERVERS,
      sdkMcpServers: ["qdesk"],
      sdkMcpServerManifests: wireObject([["qdesk", QDESK_MANIFEST]]),
    }),
  );
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  let live: readonly JsonRecord[] = [];
  if (fate === "dies") {
    // `agy` connects what its folder names with its first message.
    stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Hello" } });
    await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
    stdin.push(controlLine("reconnect-1", { subtype: "mcp_reconnect", serverName: "qdesk" }));
    await waitUntil(() => findControlReply(harness.emitted, "reconnect-1") !== undefined);
    live = await statusRows(harness, stdin, "online");
    agy.closeIncoming();
    await Bun.sleep(1);
  }
  const rows = await statusRows(harness, stdin, "offline");
  stdin.end();
  await running;
  return { live, rows };
}

function rowOf(rows: readonly JsonRecord[], name: string): JsonRecord | undefined {
  return rows.find((row) => stringField(row, "name") === name);
}

/** The four rows as Desktop's Connectors would show them with no `agy` live, and why the first that failed did. */
function unreachedOf(rows: readonly JsonRecord[]): readonly (string | undefined)[][] {
  return [
    ...rows.map((row) => [stringField(row, "name"), stringField(row, "scope"), stringField(row, "status")]),
    [stringField(rowOf(rows, "qown"), "error")],
  ];
}

test("when agy never opens, every server Desktop and agy's own config name is listed, failed with why", async () => {
  expect(unreachedOf((await lifecycleScene("refuses")).rows)).toEqual([
    ...UNREACHED,
    [expect.stringContaining("quota exhausted")],
  ]);
});

test("reconnecting retains the relay manifest, but child exit marks all active servers failed", async () => {
  const { live, rows } = await lifecycleScene("dies");
  expect(rowOf(live, "qdesk")).toMatchObject({
    status: "connected",
    serverInfo: { name: "qdesk", version: "2.1.0" },
    tools: [{ name: "show_pane", description: "Shows a pane" }],
  });
  expect(unreachedOf(rows)).toEqual([...UNREACHED, ["agy is not running"]]);
  for (const row of rows.filter((entry) => entry.status === "failed")) {
    expect(stringField(row, "error")?.length ?? 0, String(row.name)).toBeGreaterThan(0);
  }
});

test("mcp_set_servers and mcp_reconnect apply immediately during an open agy turn without waiting for prompt end", async () => {
  const promptGate = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return promptGate.promise;
    }
    return { kind: "result", result: {} };
  });
  let currentOwn: readonly OwnMcpServer[] = OWN_SERVERS;
  const harness = createSessionHarness({ argv: [], agy, agyCatalog: [], ownMcpServers: currentOwn });
  const deps = { ...harness.deps, readOwnMcpServers: () => Promise.resolve(currentOwn) };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["qdesk"] }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "long running turn" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "prompt"));
  stdin.push(controlLine("set-mid", { subtype: "mcp_set_servers", sdkMcpServers: ["qdesk", "qmid"] }));
  await waitUntil(() => findControlReply(harness.emitted, "set-mid") !== undefined);
  currentOwn = [{ name: "qoff", transport: "http", isDisabled: true }];
  stdin.push(controlLine("rec-mid", { subtype: "mcp_reconnect", serverName: "qmid" }));
  await waitUntil(() => findControlReply(harness.emitted, "rec-mid") !== undefined);
  const rows = await statusRows(harness, stdin, "status-mid");
  promptGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;
  expect(rowOf(rows, "qmid")?.status).toBe("pending");
  expect(rowOf(rows, "qown")).toBeUndefined();
});
