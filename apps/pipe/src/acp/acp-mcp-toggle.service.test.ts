import { expect, test } from "bun:test";
import { NEON } from "./_acp-adopt-helpers.ts";
import { turnResults, userLine } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { type AgentReply, askOf, createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The person turns an MCP server off or on in Connectors while the session runs. Off, no call of it runs from then on,
 * in the `agy` that still has it either, and the next message goes to an `agy` started without it. On, it is back.
 */

const DOCS = "qdocs";
const SERVERS = wireObject([
  [DOCS, { type: "stdio", command: "/opt/qdocs", args: [], env: {} }],
  ["qmail", { type: "stdio", command: "/opt/qmail", args: [], env: {} }],
]);

interface ToggleWorld {
  /** What `agy` was told of each call of the server it made, one a message. */
  readonly replies: readonly AgentReply[];
  /** The servers turned off in the `agy` the next message is given to; undefined when none was asked for. */
  serversOff(): unknown;
  /** The names in the folder `agy` reads its servers from. */
  registered(): readonly string[];
  ask(id: string, request: JsonRecord): Promise<JsonRecord | undefined>;
  message(uuid: string): Promise<void>;
  status(id: string, serverName: string): Promise<string | undefined>;
}

/** A session in the mode that asks nobody, whose `agy` calls the server's tool in every turn. */
async function inSession(body: (world: ToggleWorld) => Promise<void>): Promise<void> {
  let calls = 0;
  const agy = createFakeAgy(async (method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      calls += 1;
      const made = calls;
      const rawInput = wireObject([
        ["ServerName", DOCS],
        ["ToolName", "search"],
        ["Arguments", {}],
      ]);
      self.emit(askOf({ toolCallId: `call-${made}`, name: "call_mcp_tool", title: "search", rawInput }));
      await waitUntil(() => self.replies.length >= made, "the call was answered");
    }
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
  const harness = createSessionHarness({
    argv: [`--model=${NEON}`, "--permission-mode=bypassPermissions"],
    agy,
    ownMcpServers: [
      { name: "qown", transport: "http", isDisabled: false },
      { name: "qshut", transport: "http", isDisabled: true },
    ],
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  const ask = async (id: string, request: JsonRecord): Promise<JsonRecord | undefined> => {
    stdin.push(controlLine(id, request));
    await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, `the answer to ${id}`);
    return recordField(findControlReply(harness.emitted, id), "response");
  };
  await ask("init", { subtype: "initialize", mcpServers: SERVERS });
  await body({
    replies: agy.replies,
    serversOff: () => agy.calls.findLast(({ method }) => method === "configure")?.params.serversOff,
    registered: () => (harness.registrations.at(-1) ?? []).map(({ name }) => name),
    ask,
    message: async (uuid: string): Promise<void> => {
      const before = turnResults(harness.emitted).length;
      stdin.push(userLine(uuid));
      await waitUntil(() => turnResults(harness.emitted).length > before, `the end of ${uuid}`);
    },
    status: async (id: string, serverName: string): Promise<string | undefined> => {
      const answer = recordField(await ask(id, { subtype: "mcp_status" }), "response");
      const rows = arrayField(answer, "mcpServers").filter(isJsonRecord);
      return stringField(
        rows.find((row) => row.name === serverName),
        "status",
      );
    },
  });
  stdin.end();
  await running;
}

function toggleOf(serverName: string, isEnabled: boolean): JsonRecord {
  return { subtype: "mcp_toggle", serverName, enabled: isEnabled };
}

test("a server turned off runs no call more, whoever still has it, and comes back when it is turned on", async () => {
  await inSession(async (world) => {
    await world.message("u-1");
    expect(await world.ask("off", toggleOf(DOCS, false))).toMatchObject({ subtype: "success" });
    expect(await world.ask("off-again", toggleOf(DOCS, false))).toMatchObject({ subtype: "success" });
    expect(world.serversOff()).toEqual([DOCS]);
    expect(world.registered()).toEqual(["qmail"]);
    expect(await world.status("status-off", DOCS)).toBe("disabled");
    await world.message("u-2");
    expect(await world.ask("on", toggleOf(DOCS, true))).toMatchObject({ subtype: "success" });
    expect(world.serversOff()).toEqual([]);
    expect([...world.registered()].sort()).toEqual([DOCS, "qmail"]);
    expect(await world.status("status-on", DOCS)).not.toBe("disabled");
    await world.message("u-3");
    expect(world.replies).toEqual([
      { id: "call-1", decision: "allow" },
      { id: "call-2", decision: "refuse", text: expect.stringContaining("turned this MCP server off") },
      { id: "call-3", decision: "allow" },
    ]);
  });
});

test("a server turned off stays off when Desktop sends the servers again", async () => {
  await inSession(async (world) => {
    await world.message("u-1");
    await world.ask("off", toggleOf(DOCS, false));
    await world.ask("set", { subtype: "mcp_set_servers", servers: SERVERS });
    expect(world.registered()).toEqual(["qmail"]);
    expect(await world.status("status", DOCS)).toBe("disabled");
  });
});

test("one of agy's own servers can be turned off and on, but one its settings turn off is turned on there", async () => {
  await inSession(async (world) => {
    expect(await world.ask("off", toggleOf("qown", false))).toMatchObject({ subtype: "success" });
    expect(await world.status("status-off", "qown")).toBe("disabled");
    expect(await world.ask("on", toggleOf("qown", true))).toMatchObject({ subtype: "success" });
    expect(await world.status("status-on", "qown")).not.toBe("disabled");
    expect(await world.ask("shut", toggleOf("qshut", true))).toMatchObject({
      subtype: "error",
      error: expect.stringContaining("turn it on there"),
    });
  });
});

test("a switch of a server the session does not have, or that says neither off nor on, says so", async () => {
  await inSession(async (world) => {
    expect((await world.ask("gone", toggleOf("qgone", false)))?.error).toBe("Server not found: qgone");
    expect((await world.ask("unnamed", { subtype: "mcp_toggle", enabled: true }))?.error).toContain(
      "serverName",
    );
    expect((await world.ask("neither", { subtype: "mcp_toggle", serverName: DOCS }))?.error).toContain(
      "enabled",
    );
  });
});
