import { expect, test } from "bun:test";
import { plainAgy } from "./_acp-brief-scene.ts";
import { connectorRowOf, connectorRows } from "./_acp-desktop-side.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type SessionHarness,
} from "./_acp-fake.ts";
import type { FakeContextOptions } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import type { AgyCatalogServer } from "./acp-context.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { ownMcpServersOf } from "./acp-mcp-status.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Behavior tests for Desktop's Connectors on `seatd-pipe --agy`: each `mcp_status` row carries `scope`, its transport
 * alone and its tools; its status is read back from `agy`'s catalog against when the server was handed to `agy`, which
 * connects what its MCP folder names with its first message;
 * `agy`'s own servers are listed too; and no row carries a command, url, env value or header.
 */

/** The fake clock starts at 1,700,000,000,000 ms and steps 100 ms a read: a folder written after the open. */
const AFTER_OPEN_MS = 1_700_000_100_000;
const BEFORE_OPEN_MS = 1_600_000_000_000;
/** Longer than `agy` is given to connect what its folder names, from its first message on. */
const PAST_GRACE_MS = 60_000;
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
  /** `false` when this session's `agy` lists none of the relayed servers' tools. */
  readonly isRelayedListedOnOpen?: boolean;
  readonly desktopServers?: JsonRecord;
}

/** A session whose first message was answered: `early` as its turn ended, `rows` once `agy` had its time to connect. */
async function statusScene(
  context: SceneOptions,
  more: (harness: SessionHarness, stdin: ReturnType<typeof createLineStream>) => Promise<void> = () =>
    Promise.resolve(),
): Promise<{
  readonly harness: SessionHarness;
  readonly early: readonly JsonRecord[];
  readonly rows: readonly JsonRecord[];
}> {
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: plainAgy(),
    ...context,
  });
  const clock = { ahead: 0 };
  const deps = { ...harness.deps, now: (): number => harness.deps.now() + clock.ahead };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      mcpServers: context.desktopServers ?? DESKTOP_SERVERS,
      sdkMcpServers: ["qdesk"],
      sdkMcpServerManifests: MANIFESTS,
    }),
  );
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Hello" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"), "the first turn's end");
  const early = await connectorRows({ stdin, emitted: harness.emitted }, "status-early");
  await more(harness, stdin);
  clock.ahead = PAST_GRACE_MS;
  const rows = await connectorRows({ stdin, emitted: harness.emitted }, "status-1");
  stdin.end();
  await running;
  return { harness, early, rows };
}

test("an external server agy catalogued after the open is connected; one it did not, or only before, is failed", async () => {
  const { harness, early, rows } = await statusScene({
    agyCatalog: [folder("qdesk", AFTER_OPEN_MS, ["show_pane"]), folder("qhttp", BEFORE_OPEN_MS)],
  });
  expect(connectorRowOf(early, "qstdio")).toMatchObject({ status: "pending", config: { type: "stdio" } });
  expect(connectorRowOf(rows, "qdesk")).toMatchObject({
    status: "connected",
    scope: "dynamic",
    serverInfo: { name: "qdesk", version: "2.1.0" },
    tools: [{ name: "show_pane", description: "Shows a pane" }, { name: "hide_pane" }],
  });
  expect(connectorRowOf(rows, "qdesk")).not.toHaveProperty("config");
  expect(connectorRowOf(rows, "qstdio")).toMatchObject({
    status: "failed",
    error: "agy did not connect this server",
    config: { type: "stdio" },
  });
  expect(connectorRowOf(rows, "qhttp")).toMatchObject({ status: "failed", config: { type: "http" } });
  const init = harness.emitted.find((line) => line.type === "system" && line.subtype === "init");
  expect(init?.mcp_servers).toEqual([
    { name: "qstdio", status: "pending" },
    { name: "qhttp", status: "pending" },
    { name: "qdesk", status: "pending" },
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

test("fresh catalogs describe unverified servers under Desktop names without exposing credentials or crediting another session's relay", async () => {
  const own = ownMcpServersOf(OWN_CONFIG);
  expect(own).toEqual([
    { name: "qurl", transport: "http", isDisabled: false },
    { name: "qcmd", transport: "stdio", isDisabled: false },
    { name: "qoff", transport: "http", isDisabled: true },
    { name: "qhttp", transport: "http", isDisabled: false },
  ]);
  const browser = "Claude Browser-2.Ün_𐀀x+";
  const { harness, early, rows } = await statusScene({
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
  expect(connectorRowOf(rows, "qdesk")).toMatchObject({
    status: "failed",
    error: "agy did not connect this server",
  });
  expect(connectorRowOf(rows, browser)).toMatchObject({ status: "pending", tools: [{ name: "navigate" }] });
  const init = harness.emitted.find((line) => line.type === "system" && line.subtype === "init");
  const shown = JSON.stringify([rows, init?.mcp_servers]);
  expect(shown).not.toContain("qsecret");
  expect(shown).not.toContain("mcp.example.test");
  expect(connectorRowOf(rows, "qhttp")).toEqual({
    name: "qhttp",
    status: "pending",
    error: expect.stringContaining("shared catalog"),
    scope: "dynamic",
    config: { type: "http" },
    tools: [{ name: "qtool", description: "qtool does it" }],
  });
  expect(connectorRowOf(rows, "qurl")).toMatchObject({
    status: "pending",
    error: expect.stringContaining("shared catalog"),
    scope: "user",
    tools: [{ name: "qtool" }],
  });
  expect(connectorRowOf(early, "qcmd")).toMatchObject({
    status: "pending",
    scope: "user",
    config: { type: "stdio" },
  });
  expect(connectorRowOf(rows, "qcmd")).toMatchObject({ status: "failed", scope: "user" });
  expect(connectorRowOf(rows, "qoff")).toMatchObject({ status: "disabled", scope: "user" });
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
    const before = await connectorRows({ stdin, emitted: harness.emitted }, "status-0");
    expect(connectorRowOf(before, "qdesk")?.status).toBe("connected");
    expect(connectorRowOf(before, "qadded")?.status).toBe("pending");
    harness.agyListsTools("qadded");
  });
  expect(connectorRowOf(rows, "qadded")?.status).toBe("connected");
});
