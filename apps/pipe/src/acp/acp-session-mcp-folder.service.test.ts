import { expect, test } from "bun:test";
import {
  ARGV,
  callsOf,
  initLine,
  MODEL_IDS,
  missingFrom,
  plainAgy,
  promptTextOf,
  runLines,
  userLine,
} from "./_acp-brief-scene.ts";
import { controlLine, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import type { FakeAgy } from "./_acp-fake-connection.ts";
import { BRIDGE_URL_PREFIX } from "./_acp-fake-stores.ts";
import type { AcpMcpServer, AcpSessionDeps } from "./acp.types.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";

/*
 * How a session's MCP servers reach `agy`: through its MCP folder, where every tool stays callable, and by the names
 * `agy` calls them by in its brief.
 */

interface FolderWorld {
  readonly agy: FakeAgy;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly deps: AcpSessionDeps;
  readonly written: (readonly AcpMcpServer[])[];
}

/** A session whose `agy` reads its servers from its MCP folder. */
function folderWorld(
  options: {
    /** The session runs schedules itself, through a server of its own that Desktop never lists. */
    readonly isScheduleOwner?: boolean;
    /** Servers `agy`'s own config names, which it connects itself from its start. */
    readonly ownMcpServers?: readonly OwnMcpServer[];
    /** The folder takes this many writes, then refuses each one. */
    readonly writesTaken?: number;
  } = {},
): FolderWorld {
  const written: (readonly AcpMcpServer[])[] = [];
  const agy = plainAgy();
  const harness = createSessionHarness({ argv: ARGV, agy, ownMcpServers: options.ownMcpServers ?? [] });
  const deps: AcpSessionDeps = {
    ...harness.deps,
    desktopModelIds: MODEL_IDS,
    agyRegistration: {
      write: (servers: readonly AcpMcpServer[]): void => {
        if (written.length >= (options.writesTaken ?? Number.POSITIVE_INFINITY)) {
          throw new Error("ENOSPC: no space left on device, write");
        }
        written.push(servers);
      },
    },
    ...(options.isScheduleOwner === true && {
      ownedScheduleClock: { now: (): number => 0, armAt: () => (): void => undefined },
    }),
  };
  return { agy, harness, deps, written };
}

test("agy's MCP folder holds Desktop's servers at this launcher's bridge before agy starts, and the first prompt is the person's", async () => {
  const world = folderWorld();
  const writtenAtStart: number[] = [];
  const deps: AcpSessionDeps = {
    ...world.deps,
    startAgy: (...started) => {
      writtenAtStart.push(world.written.length);
      return world.deps.startAgy(...started);
    },
  };
  await runLines(deps, [initLine(), userLine("u-1", "Start a session on Opus")]);

  expect(writtenAtStart).toEqual([1]);
  expect(world.written.at(-1)).toEqual([
    {
      name: "ccd_session",
      type: "http",
      url: `${BRIDGE_URL_PREFIX}/ccd_session`,
      headers: [{ name: "Authorization", value: "Bearer test-bridge-token" }],
    },
  ]);
  expect(callsOf(world.agy, "prompt").map(promptTextOf)).toEqual(["Start a session on Opus"]);
  const brief = world.agy.briefs.at(-1);
  expect(missingFrom(brief)).toEqual([]);
  expect(brief).toContain(
    '`call_mcp_tool` (`ServerName: "<server>"`, `ToolName: "<tool>"`, `Arguments: { ... }`)',
  );
});

test("a server of the session's own, which Desktop never lists, is registered like any other", async () => {
  const world = folderWorld({ isScheduleOwner: true });
  await runLines(world.deps, [controlLine("init-1", { subtype: "initialize" })]);
  expect(world.written.at(-1)?.map((server) => server.name)).toEqual(["seatd_owned_schedules"]);
});

test("a server agy's own config already names stays agy's own: it is not written to the folder", async () => {
  const world = folderWorld({ ownMcpServers: [{ name: "exa", transport: "http", isDisabled: false }] });
  const init = controlLine("init-1", {
    subtype: "initialize",
    sdkMcpServers: ["ccd_session"],
    mcpServers: { exa: { type: "http", url: "https://mcp.example.test/exa", headers: {} } },
  });
  await runLines(world.deps, [init]);

  expect(world.written.at(-1)?.map((server) => server.name)).toEqual(["ccd_session"]);
  expect(world.agy.briefs.at(-1)).toContain(
    "### Server `exa`\n\nYour own configuration has an MCP server of this name, and that one is the server your calls reach",
  );
});

test("a server whose name agy takes no calls under is named as Desktop writes it in a tool's name", async () => {
  const world = folderWorld();
  await runLines(world.deps, [initLine(["ccd_session", "Claude Browser"])]);

  expect(world.agy.briefs.at(-1)).toContain("### Server `Claude_Browser`");
  expect(world.agy.briefs.at(-1)).not.toContain("`Claude Browser`");
});

test("an MCP folder that cannot be written fails the open, and the server change, with its reason", async () => {
  const unopened = folderWorld({ writesTaken: 0 });
  await runLines(unopened.deps, [initLine()]);
  expect(findControlReply(unopened.harness.emitted, "init-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("ENOSPC: no space left on device") },
  });
  expect(callsOf(unopened.agy, "prompt")).toEqual([]);

  const changed = folderWorld({ writesTaken: 1 });
  const change = controlLine("set-1", {
    subtype: "mcp_set_servers",
    sdkMcpServers: ["ccd_session", "ccd_view"],
  });
  await runLines(changed.deps, [initLine(), change, userLine("u-1", "Open the diff")]);
  expect(findControlReply(changed.harness.emitted, "init-1")).toMatchObject({
    response: { subtype: "success" },
  });
  expect(findControlReply(changed.harness.emitted, "set-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("ENOSPC: no space left on device") },
  });
  expect(changed.agy.briefs.at(-1)).not.toContain("### Server `ccd_view`");
});
