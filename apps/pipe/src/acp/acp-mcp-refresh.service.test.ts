import { expect, test } from "bun:test";
import { loseAgy, NEON } from "./_acp-adopt-helpers.ts";
import { plainAgy } from "./_acp-brief-scene.ts";
import { askSession } from "./_acp-desktop-side.ts";
import { createLineStream, createSessionHarness } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What Desktop is told of the MCP servers it asks for on `seatd-pipe --agy`: an entry that is no server is named with
 * why, and never with what it holds, whether `agy` runs or has to be started again; and a server the session does not
 * have cannot be reconnected, in the words Claude Code refuses it with.
 */

const TOKEN = "test-token-never-said";
const GOOD = { type: "stdio", command: "/opt/qserver", args: [], env: {} };
const NO_URL = 'Invalid MCP server config: "url" must be a non-empty string for type "http"';
const SERVERS = wireObject([
  ["qgood", GOOD],
  ["qbroken", { type: "http", headers: { authorization: TOKEN } }],
]);

interface RefreshWorld {
  /** Everything Desktop was told and everything logged, as text. */
  said(): string;
  startCount(): number;
  ask(id: string, request: JsonRecord): Promise<JsonRecord | undefined>;
  /** `agy` is lost, once it has answered a message. */
  lose(): Promise<void>;
}

/** Runs `body` on a session Desktop initialized with `mcpServers`; an `agy` that is lost can be started again. */
async function onRefreshWorld(
  mcpServers: JsonRecord,
  body: (world: RefreshWorld) => Promise<void>,
  args: readonly string[] = [],
): Promise<void> {
  const first = plainAgy();
  const connections = [first.connection, plainAgy().connection];
  const harness = createSessionHarness({
    argv: [`--model=${NEON}`, ...args],
    agy: first,
    ownMcpServers: [{ name: "qown", transport: "http", isDisabled: false }],
  });
  const logged: string[] = [];
  let starts = 0;
  const deps: AcpSessionDeps = {
    ...harness.deps,
    log: (line: string): void => {
      logged.push(line);
    },
    startAgy: () => {
      starts += 1;
      return { connection: connections.shift(), reason: "no more children" };
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  const ask = (id: string, request: JsonRecord): Promise<JsonRecord | undefined> =>
    askSession({ stdin, emitted: harness.emitted }, id, request);
  await ask("init-1", { subtype: "initialize", mcpServers });
  await body({
    said: () => JSON.stringify([harness.emitted, logged]),
    startCount: () => starts,
    ask,
    lose: async (): Promise<void> => {
      stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Hello" } });
      await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
      await loseAgy(harness, first);
    },
  });
  stdin.end();
  await running;
}

test.each(["running", "lost"])(
  "with agy %s, a malformed server is answered by name with why, and the others are taken",
  async (state) => {
    await onRefreshWorld({}, async ({ ask, lose, said }) => {
      if (state === "lost") {
        await lose();
      }
      expect(await ask("set-1", { subtype: "mcp_set_servers", servers: SERVERS })).toMatchObject({
        subtype: "success",
        response: { added: ["qgood"], removed: [], errors: { qbroken: NO_URL } },
      });
      expect(said()).not.toContain(TOKEN);
    });
  },
);

test("a malformed server of an initialize, whose answer has no place for it, is logged by name with why", async () => {
  await onRefreshWorld(SERVERS, ({ said }) => {
    expect(said()).toContain("qbroken");
    expect(said()).toContain("must be a non-empty string for type");
    expect(said()).not.toContain(TOKEN);
    return Promise.resolve();
  });
});

test("a malformed server of --mcp-config is logged once by name with why", async () => {
  const config = JSON.stringify({ mcpServers: SERVERS });
  await onRefreshWorld(
    {},
    async ({ ask, said }) => {
      await ask("set-1", { subtype: "mcp_set_servers", servers: {} });
      expect(said().split("left out --mcp-config's MCP server").length).toBe(2);
      expect(said()).toContain("qbroken");
      expect(said()).not.toContain(TOKEN);
    },
    [`--mcp-config=${config}`],
  );
});

test("a --mcp-config that is no JSON is said once to be left out, and its text is not repeated", async () => {
  await onRefreshWorld(
    {},
    async ({ ask, said }) => {
      await ask("set-1", { subtype: "mcp_set_servers", servers: {} });
      expect(said().split("left out a --mcp-config that is neither").length).toBe(2);
      expect(said()).not.toContain(TOKEN);
    },
    [`--mcp-config={"mcpServers":{"qbroken":"${TOKEN}"`],
  );
});

test("reconnecting a server the session does not have is refused, and starts no agy for it", async () => {
  await onRefreshWorld(SERVERS, async ({ ask, lose, startCount }) => {
    for (const serverName of ["qgood", "qown"]) {
      expect(await ask(serverName, { subtype: "mcp_reconnect", serverName })).toMatchObject({
        subtype: "success",
      });
    }
    for (const serverName of ["qgone", "qbroken"]) {
      expect(await ask(serverName, { subtype: "mcp_reconnect", serverName })).toMatchObject({
        subtype: "error",
        error: `Server not found: ${serverName}`,
      });
    }
    for (const [id, named] of [
      ["unnamed", {}],
      ["number", { serverName: 5 }],
    ] as const) {
      expect(await ask(id, { subtype: "mcp_reconnect", ...named })).toMatchObject({
        subtype: "error",
        error: "mcp_reconnect: serverName must be a string",
      });
    }
    await lose();
    const starts = startCount();
    expect(await ask("after", { subtype: "mcp_reconnect", serverName: "qgone" })).toMatchObject({
      error: "Server not found: qgone",
    });
    expect(startCount()).toBe(starts);
  });
});
