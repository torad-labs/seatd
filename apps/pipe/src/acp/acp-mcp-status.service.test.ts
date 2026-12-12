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
import { agyCatalogNameOf, ownMcpServersOf } from "./acp-mcp-status.policy.ts";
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
  /** `agy` dies once the session has opened, so none is live when Desktop asks. */
  readonly isDeadAfterOpen?: boolean;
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
  if (context.isDeadAfterOpen === true) {
    agy.closeIncoming();
    await Bun.sleep(1);
  }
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

test("a relayed Desktop server lists every tool of its manifest and its serverInfo", async () => {
  const { rows } = await statusScene({
    agyCatalog: [folder("qdesk", AFTER_OPEN_MS, ["show_pane"])],
  });
  expect(rowOf(rows, "qdesk")).toMatchObject({
    serverInfo: { name: "qdesk", version: "2.1.0" },
    tools: [{ name: "show_pane", description: "Shows a pane" }, { name: "hide_pane" }],
  });
});

test("no row, in mcp_status or system init, carries a command, url, argument, env value or header", async () => {
  const { harness, rows } = await statusScene({ agyCatalog: [folder("qhttp", AFTER_OPEN_MS)] });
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
});

test("agy's own servers are listed as user servers: connected once catalogued, pending until then, or off", async () => {
  const { rows } = await statusScene({
    agyCatalog: [folder("qown", AFTER_OPEN_MS)],
    ownMcpServers: [
      { name: "qown", transport: "http", isDisabled: false },
      { name: "qslow", transport: "stdio", isDisabled: false },
      { name: "qoff", transport: "http", isDisabled: true },
      { name: "qhttp", transport: "http", isDisabled: false },
    ],
  });
  expect(rowOf(rows, "qown")).toMatchObject({
    status: "connected",
    scope: "user",
    tools: [{ name: "qtool" }],
  });
  expect(rowOf(rows, "qslow")).toMatchObject({ status: "pending", scope: "user", config: { type: "stdio" } });
  expect(rowOf(rows, "qoff")).toMatchObject({ status: "disabled", scope: "user" });
  expect(rows.filter((row) => stringField(row, "name") === "qhttp")).toEqual([
    expect.objectContaining({ scope: "dynamic" }),
  ]);
});

test("a relayed server mcp_set_servers adds is pending until this session's agy lists its tools", async () => {
  const catalog: AgyCatalogServer[] = [];
  const { rows } = await statusScene({ agyCatalog: catalog }, async (harness, stdin) => {
    stdin.push(controlLine("set-1", { subtype: "mcp_set_servers", sdkMcpServers: ["qdesk", "qadded"] }));
    await waitUntil(() => findControlReply(harness.emitted, "set-1") !== undefined);
    stdin.push(controlLine("status-0", { subtype: "mcp_status" }));
    await waitUntil(() => findControlReply(harness.emitted, "status-0") !== undefined);
    const before = arrayField(
      recordField(recordField(findControlReply(harness.emitted, "status-0"), "response"), "response"),
      "mcpServers",
    ).filter(isJsonRecord);
    expect(rowOf(before, "qadded")?.status).toBe("pending");
    harness.agyListsTools("qadded");
  });
  expect(rowOf(rows, "qadded")?.status).toBe("connected");
});

test("a relayed server another session's agy catalogued after the open is failed: only this agy's listing counts", async () => {
  const { rows } = await statusScene({
    agyCatalog: [folder("qdesk", AFTER_OPEN_MS, ["show_pane"])],
    isRelayedListedOnOpen: false,
  });
  expect(rowOf(rows, "qdesk")).toMatchObject({ status: "failed", error: "agy did not connect this server" });
});

test("a server whose name agy rewrites is found in the folder agy named after it", async () => {
  const { rows } = await statusScene({
    agyCatalog: [folder("Claude_Browser", AFTER_OPEN_MS, ["navigate"])],
    desktopServers: wireObject([
      ["Claude Browser", { type: "http", url: "https://browser.example.test/mcp" }],
    ]),
  });
  expect(rowOf(rows, "Claude Browser")).toMatchObject({
    status: "connected",
    tools: [{ name: "navigate" }],
  });
});

test("with no live agy every server that is not off has failed, with why, and none is connected or pending", async () => {
  const { rows } = await statusScene({
    agyCatalog: [folder("qhttp", AFTER_OPEN_MS), folder("qstdio", AFTER_OPEN_MS)],
    isDeadAfterOpen: true,
  });
  expect(rows.map((row) => row.name)).toEqual(["qstdio", "qhttp", "qdesk"]);
  for (const row of rows) {
    expect(row.status).toBe("failed");
    expect(stringField(row, "error")?.length ?? 0).toBeGreaterThan(0);
  }
});

test("agy names a catalog folder after a server with every character but letters, digits, _ and - made _", () => {
  expect(agyCatalogNameOf("Claude Browser")).toBe("Claude_Browser");
  expect(agyCatalogNameOf("qn.dot.name")).toBe("qn_dot_name");
  expect(agyCatalogNameOf("qn-dash_under")).toBe("qn-dash_under");
  expect(agyCatalogNameOf("qn(paren)+plus")).toBe("qn_paren__plus");
  expect(agyCatalogNameOf("qnÜnï")).toBe("qn_n_");
  expect(agyCatalogNameOf("qe😀x")).toBe("qe_x");
});

test("agy's own config gives names and transports alone, whatever else its entries hold", () => {
  const own = ownMcpServersOf({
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
      qodd: { note: "no transport" },
    },
  });
  expect(own).toEqual([
    { name: "qurl", transport: "http", isDisabled: false },
    { name: "qcmd", transport: "stdio", isDisabled: false },
    { name: "qoff", transport: "http", isDisabled: true },
  ]);
});
