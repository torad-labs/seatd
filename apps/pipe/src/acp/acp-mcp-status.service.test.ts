import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  type SessionHarness,
} from "./_acp-fake.ts";
import type { FakeContextOptions } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import type { AgyCatalogServer } from "./acp-context.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { ownMcpServersOf } from "./acp-mcp-status.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Behavior tests for Desktop's Connectors on `seatd-pipe --acp`: each `mcp_status` row carries `scope`, its transport
 * alone and its tools; its status is read back from `agy`'s catalog against when the server was handed to `agy`;
 * `agy`'s own servers are listed too; and no row carries a command, url, env value or header.
 */

/** The fake clock starts at 1,700,000,000,000 ms and steps 100 ms a read: a folder written after the open. */
const AFTER_OPEN_MS = 1_700_000_100_000;
const BEFORE_OPEN_MS = 1_600_000_000_000;
const QUERY_URL = "https://mcp.example.test/q?key=qsecret";

function folder(name: string, writtenAtMs: number, tools: readonly string[] = ["qtool"]): AgyCatalogServer {
  return {
    name,
    writtenAtMs,
    tools: tools.map((tool) => ({ name: tool, description: `${tool} does it`, bytes: 10 })),
  };
}

const DESKTOP_SERVERS = wireObject([
  [
    "qstdio",
    {
      type: "stdio",
      command: "/opt/qsecret-server",
      args: ["--token=qsecret"],
      env: wireObject([["QKEY", "qsecret"]]),
    },
  ],
  ["qhttp", { type: "http", url: QUERY_URL, headers: wireObject([["Authorization", "Bearer qsecret"]]) }],
]);

const MANIFESTS = wireObject([
  [
    "qdesk",
    {
      initializeResult: { serverInfo: { name: "qdesk", version: "2.1.0" } },
      toolsListResult: { tools: [{ name: "show_pane", description: "Shows a pane" }, { name: "hide_pane" }] },
    },
  ],
]);

interface SceneOptions extends FakeContextOptions {
  /** `false` when this session's `agy` lists none of the relayed servers' tools as it opens. */
  readonly isRelayedListedOnOpen?: boolean;
  readonly desktopServers?: JsonRecord;
}

async function statusScene(
  context: SceneOptions,
  more: (harness: SessionHarness, stdin: ReturnType<typeof createLineStream>) => Promise<void> = () =>
    Promise.resolve(),
): Promise<{ readonly harness: SessionHarness; readonly rows: readonly JsonRecord[] }> {
  const agy = createFakeAgy((method) => {
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy, ...context });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      mcpServers: context.desktopServers ?? DESKTOP_SERVERS,
      sdkMcpServers: ["qdesk"],
      sdkMcpServerManifests: MANIFESTS,
    }),
  );
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await more(harness, stdin);
  stdin.push(controlLine("status-1", { subtype: "mcp_status" }));
  await waitUntil(() => findControlReply(harness.emitted, "status-1") !== undefined);
  stdin.end();
  await running;
  const body = recordField(
    recordField(findControlReply(harness.emitted, "status-1"), "response"),
    "response",
  );
  return { harness, rows: arrayField(body, "mcpServers").filter(isJsonRecord) };
}

function rowOf(rows: readonly JsonRecord[], name: string): JsonRecord | undefined {
  return rows.find((row) => stringField(row, "name") === name);
}

test("an external server agy catalogued after the open is connected; one it did not, or only before, is failed", async () => {
  const { harness, rows } = await statusScene({
    agyCatalog: [folder("qdesk", AFTER_OPEN_MS, ["show_pane"]), folder("qhttp", BEFORE_OPEN_MS)],
  });
  expect(rowOf(rows, "qdesk")).toMatchObject({
    status: "connected",
    scope: "dynamic",
    serverInfo: { name: "qdesk", version: "2.1.0" },
    tools: [{ name: "show_pane", description: "Shows a pane" }, { name: "hide_pane" }],
  });
  expect(rowOf(rows, "qdesk")).not.toHaveProperty("config");
  expect(rowOf(rows, "qstdio")).toMatchObject({
    status: "failed",
    error: "agy did not connect this server",
    config: { type: "stdio" },
  });
  expect(rowOf(rows, "qhttp")).toMatchObject({ status: "failed", config: { type: "http" } });
  const init = harness.emitted.find((line) => line.type === "system" && line.subtype === "init");
  expect(init?.mcp_servers).toEqual([
    { name: "qstdio", status: "failed" },
    { name: "qhttp", status: "failed" },
    { name: "qdesk", status: "connected" },
  ]);
});

const OWN_CONFIG: JsonRecord = {
  mcpServers: {
    qurl: {
      serverUrl: QUERY_URL,
      headers: wireObject([["Authorization", "Bearer qsecret"]]),
      disabled: false,
    },
    qcmd: {
      command: "/opt/qsecret-server",
      args: ["--token=qsecret"],
      env: wireObject([["QKEY", "qsecret"]]),
    },
    qoff: { serverUrl: QUERY_URL, disabled: true },
    qhttp: { serverUrl: QUERY_URL },
    qodd: { note: "no transport" },
  },
};

test("fresh external catalogs connect under Desktop names without exposing credentials or crediting another session's relay", async () => {
  const own = ownMcpServersOf(OWN_CONFIG);
  expect(own).toEqual([
    { name: "qurl", transport: "http", isDisabled: false },
    { name: "qcmd", transport: "stdio", isDisabled: false },
    { name: "qoff", transport: "http", isDisabled: true },
    { name: "qhttp", transport: "http", isDisabled: false },
  ]);
  const browser = "Claude Browser-2.Ün_𐀀x+";
  const { harness, rows } = await statusScene({
    isRelayedListedOnOpen: false,
    ownMcpServers: own,
    desktopServers: { ...DESKTOP_SERVERS, [browser]: { type: "http", url: QUERY_URL } },
    agyCatalog: [
      folder("qurl", AFTER_OPEN_MS),
      folder("qhttp", AFTER_OPEN_MS),
      folder("Claude_Browser-2__n__x_", AFTER_OPEN_MS, ["navigate"]),
      folder("qdesk", AFTER_OPEN_MS, ["show_pane"]),
    ],
  });
  expect(rowOf(rows, "qdesk")).toMatchObject({ status: "failed", error: "agy did not connect this server" });
  expect(rowOf(rows, browser)).toMatchObject({ status: "connected", tools: [{ name: "navigate" }] });
  const init = harness.emitted.find((line) => line.type === "system" && line.subtype === "init");
  const shown = JSON.stringify([rows, init?.mcp_servers]);
  expect(shown).not.toContain("qsecret");
  expect(shown).not.toContain("mcp.example.test");
  expect(rowOf(rows, "qhttp")).toEqual({
    name: "qhttp",
    status: "connected",
    scope: "dynamic",
    config: { type: "http" },
    tools: [{ name: "qtool", description: "qtool does it" }],
  });
  expect(rowOf(rows, "qurl")).toMatchObject({
    status: "connected",
    scope: "user",
    tools: [{ name: "qtool" }],
  });
  expect(rowOf(rows, "qcmd")).toMatchObject({ status: "pending", scope: "user", config: { type: "stdio" } });
  expect(rowOf(rows, "qoff")).toMatchObject({ status: "disabled", scope: "user" });
  expect(rows.filter((row) => stringField(row, "name") === "qhttp")).toEqual([
    expect.objectContaining({ scope: "dynamic" }),
  ]);
});

test("re-adding a listed relay keeps it connected while a new one waits for this session's listing", async () => {
  const { rows } = await statusScene({ agyCatalog: [] }, async (harness, stdin) => {
    stdin.push(controlLine("remove", { subtype: "mcp_set_servers", sdkMcpServers: ["qother"] }));
    await waitUntil(() => findControlReply(harness.emitted, "remove") !== undefined);
    stdin.push(
      controlLine("set-1", {
        subtype: "mcp_set_servers",
        sdkMcpServers: ["qdesk", "qadded"],
        sdkMcpServerManifests: MANIFESTS,
      }),
    );
    await waitUntil(() => findControlReply(harness.emitted, "set-1") !== undefined);
    stdin.push(controlLine("status-0", { subtype: "mcp_status" }));
    await waitUntil(() => findControlReply(harness.emitted, "status-0") !== undefined);
    const before = arrayField(
      recordField(recordField(findControlReply(harness.emitted, "status-0"), "response"), "response"),
      "mcpServers",
    ).filter(isJsonRecord);
    expect(rowOf(before, "qdesk")?.status).toBe("connected");
    expect(rowOf(before, "qadded")?.status).toBe("pending");
    harness.agyListsTools("qadded");
  });
  expect(rowOf(rows, "qadded")?.status).toBe("connected");
});
