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
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Desktop's Connectors across a session's life on `seatd-pipe --acp`: with no `agy` live, because it never opened or
 * died, every server Desktop and `agy`'s own config name is listed, failed with why unless it is off; and what a
 * running `agy` holds of a relayed server survives `mcp_reconnect` and a removal followed by the server's return,
 * which `agy` 1.5.15 answers without initializing or listing it again (probed November 24, 2026).
 */

const INTERNAL_ERROR = -32_603;

const DESKTOP_SERVERS = wireObject([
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
  ["qstdio", "dynamic", "failed"],
  ["qdesk", "dynamic", "failed"],
  ["qown", "user", "failed"],
  ["qoff", "user", "disabled"],
];

type AgyFate = "opens" | "refuses" | "dies";

async function lifecycleScene(
  fate: AgyFate,
  more: (harness: SessionHarness, stdin: ReturnType<typeof createLineStream>) => Promise<void> = () =>
    Promise.resolve(),
): Promise<readonly JsonRecord[]> {
  const agy = createFakeAgy((method) => {
    if (method === "session/new" && fate === "refuses") {
      return { kind: "refused", code: INTERNAL_ERROR, message: "quota exhausted" };
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: [], agy, agyCatalog: [], ownMcpServers: OWN_SERVERS });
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
  if (fate === "dies") {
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
  return arrayField(body, "mcpServers").filter(isJsonRecord);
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
  expect(unreachedOf(await lifecycleScene("refuses"))).toEqual([
    ...UNREACHED,
    [expect.stringContaining("quota exhausted")],
  ]);
});

test("when agy dies, its own servers are listed failed beside Desktop's, and an off one stays off", async () => {
  expect(unreachedOf(await lifecycleScene("dies"))).toEqual([...UNREACHED, ["agy is not running"]]);
});

test("mcp_reconnect keeps what agy holds of a relayed server: its tools and serverInfo", async () => {
  const rows = await lifecycleScene("opens", async (harness, stdin) => {
    stdin.push(controlLine("reconnect-1", { subtype: "mcp_reconnect", serverName: "qdesk" }));
    await waitUntil(() => findControlReply(harness.emitted, "reconnect-1") !== undefined);
  });
  expect(rowOf(rows, "qdesk")).toMatchObject({
    status: "connected",
    serverInfo: { name: "qdesk", version: "2.1.0" },
    tools: [{ name: "show_pane", description: "Shows a pane" }],
  });
});

test("a relayed server removed and added again is connected, as agy kept it from its first listing", async () => {
  const rows = await lifecycleScene("opens", async (harness, stdin) => {
    stdin.push(controlLine("set-1", { subtype: "mcp_set_servers", sdkMcpServers: ["qother"] }));
    await waitUntil(() => findControlReply(harness.emitted, "set-1") !== undefined);
    stdin.push(
      controlLine("set-2", {
        subtype: "mcp_set_servers",
        sdkMcpServers: ["qdesk"],
        sdkMcpServerManifests: wireObject([["qdesk", QDESK_MANIFEST]]),
      }),
    );
    await waitUntil(() => findControlReply(harness.emitted, "set-2") !== undefined);
  });
  expect(rowOf(rows, "qdesk")?.status).toBe("connected");
});

test("mcp_set_servers and mcp_reconnect apply immediately during an open agy turn without waiting for prompt end", async () => {
  const promptGate = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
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
  await waitUntil(() => agy.calls.some((call) => call.method === "session/prompt"));
  stdin.push(controlLine("set-mid", { subtype: "mcp_set_servers", sdkMcpServers: ["qdesk", "qmid"] }));
  await waitUntil(() => findControlReply(harness.emitted, "set-mid") !== undefined);
  currentOwn = [{ name: "qoff", transport: "http", isDisabled: true }];
  stdin.push(controlLine("rec-mid", { subtype: "mcp_reconnect", serverName: "qmid" }));
  await waitUntil(() => findControlReply(harness.emitted, "rec-mid") !== undefined);
  stdin.push(controlLine("status-mid", { subtype: "mcp_status" }));
  await waitUntil(() => findControlReply(harness.emitted, "status-mid") !== undefined);
  promptGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;
  const body = recordField(
    recordField(findControlReply(harness.emitted, "status-mid"), "response"),
    "response",
  );
  const rows = arrayField(body, "mcpServers").filter(isJsonRecord);
  expect(rowOf(rows, "qmid")?.status).toBe("pending");
  expect(rowOf(rows, "qown")).toBeUndefined();
});
