import { expect, test } from "bun:test";
import {
  ARGV,
  appendOf,
  callsOf,
  initLine,
  MODEL_IDS,
  missingFrom,
  NATIVE_HELLO,
  promptTextOf,
  runLines,
  userLine,
} from "./_acp-brief-scene.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { BRIDGE_URL_PREFIX } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpMcpServer, AcpSessionDeps } from "./acp.types.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * How a session's MCP servers reach `agy`: through its MCP folder, where every tool stays callable, with none sent
 * over ACP, and connected before Desktop is told the session is open, by a notice Desktop never sees.
 */

const NOTICE = "Session setup notice from Seatd";
const NOTICE_REPLY = "OK-from-the-notice-turn";
const SHORT_GATE_MS = 60;

interface FolderWorld {
  readonly agy: FakeAgy;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly deps: AcpSessionDeps;
  readonly written: (readonly AcpMcpServer[])[];
  readonly logs: string[];
}

/** `agy` ends a prompt at once, but the notice, which it starts answering, only when it is cancelled. */
async function promptAnswerOf(agy: FakeAgy, text: string): Promise<AcpAnswer> {
  if (!text.includes(NOTICE)) {
    return { kind: "result", result: { stopReason: "end_turn" } };
  }
  agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: NOTICE_REPLY } }),
  );
  await waitUntil(() => agy.calls.some((call) => call.method === "session/cancel"), "the notice's cancel");
  return { kind: "result", result: { stopReason: "cancelled" } };
}

/**
 * An `agy` that reads its servers from its MCP folder: at the first prompt of its process it connects what the folder
 * names, listing each server's tools on the loopback, and it ends a prompt that is cancelled.
 */
function folderWorld(options: {
  readonly isConnecting: boolean;
  readonly mcpGateMs?: number;
  /** The session runs schedules itself, through a server of its own that Desktop never lists. */
  readonly isScheduleOwner?: boolean;
  /** Servers `agy`'s own config names, which it connects itself from its start. */
  readonly ownMcpServers?: readonly OwnMcpServer[];
  /** The folder takes this many writes, then refuses each one. */
  readonly writesTaken?: number;
}): FolderWorld {
  const written: (readonly AcpMcpServer[])[] = [];
  const logs: string[] = [];
  let harness: ReturnType<typeof createSessionHarness> | undefined;
  let prompts = 0;
  const agy = createFakeAgy((method, params, self): AcpAnswer | Promise<AcpAnswer> => {
    if (method === "initialize") {
      return { kind: "result", result: NATIVE_HELLO };
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    prompts += 1;
    if (prompts === 1 && options.isConnecting) {
      for (const server of written.at(-1) ?? []) {
        harness?.agyListsTools(server.name);
      }
    }
    return promptAnswerOf(self, promptTextOf(params));
  });
  harness = createSessionHarness({ argv: ARGV, agy, ownMcpServers: options.ownMcpServers ?? [] });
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
    log: (line: string): void => {
      logs.push(line);
    },
    ...(options.mcpGateMs !== undefined && { mcpGateMs: options.mcpGateMs }),
    ...(options.isScheduleOwner === true && {
      ownedScheduleClock: { now: (): number => 0, armAt: () => (): void => undefined },
    }),
  };
  return { agy, harness, deps, written, logs };
}

test("agy reads its servers from its MCP folder, none over ACP, and they are connected before Desktop is told the session is open", async () => {
  const world = folderWorld({ isConnecting: true });
  const stdin = createLineStream();
  const running = runAcpSession(world.deps, stdin.iterable);
  stdin.push(initLine());
  await waitUntil(() => findControlReply(world.harness.emitted, "init-1") !== undefined, "the init reply");
  const methodsAtOpen = world.agy.calls.map((call) => call.method);
  stdin.push(userLine("u-1", "Start a session on Opus"));
  stdin.end();
  await running;

  expect(world.written.at(-1)).toEqual([
    {
      name: "ccd_session",
      type: "http",
      url: `${BRIDGE_URL_PREFIX}/ccd_session`,
      headers: [{ name: "Authorization", value: "Bearer test-bridge-token" }],
    },
  ]);
  for (const open of [...callsOf(world.agy, "session/new"), ...callsOf(world.agy, "session/resume")]) {
    expect(open.mcpServers).toEqual([]);
  }
  // The notice is the first prompt of agy's process, ended as soon as the folder's servers have connected.
  const openOrder = methodsAtOpen.filter(
    (method) => method === "session/prompt" || method === "session/cancel",
  );
  expect(openOrder).toEqual(["session/prompt", "session/cancel"]);
  const [notice, typed] = callsOf(world.agy, "session/prompt").map(promptTextOf);
  expect(notice).toContain(NOTICE);
  expect(typed).toBe("Start a session on Opus");
  // Nothing of the notice's turn, agy's answer to it among it, is drawn in Desktop or kept in the transcript.
  for (const drawn of [
    JSON.stringify(world.harness.emitted),
    JSON.stringify(world.harness.transcriptLines),
  ]) {
    expect(drawn).not.toContain(NOTICE);
    expect(drawn).not.toContain(NOTICE_REPLY);
  }
  const brief = appendOf(callsOf(world.agy, "session/resume").at(-1));
  expect(missingFrom(brief)).toEqual([]);
  expect(brief).toContain(
    '`call_mcp_tool` (`ServerName: "<server>"`, `ToolName: "<tool>"`, `Arguments: { ... }`)',
  );
  expect(world.logs.join("\n")).not.toContain("had not connected");
});

test("a server agy never connects holds the open only for the wait's bound, and that is said", async () => {
  const world = folderWorld({ isConnecting: false, mcpGateMs: SHORT_GATE_MS });
  await runLines(world.deps, [initLine(), userLine("u-1", "Hello")]);

  expect(world.logs.join("\n")).toContain(
    `agy had not connected every MCP server after ${SHORT_GATE_MS}ms; the session opens without waiting`,
  );
  expect(world.harness.emitted.some((line) => line.subtype === "init")).toBe(true);
  expect(callsOf(world.agy, "session/prompt").map(promptTextOf).at(-1)).toBe("Hello");
});

test("a server of the session's own, which Desktop never lists, is waited for like any other", async () => {
  const bare = controlLine("init-1", { subtype: "initialize" });
  const unconnected = folderWorld({ isConnecting: false, mcpGateMs: SHORT_GATE_MS, isScheduleOwner: true });
  await runLines(unconnected.deps, [bare]);
  expect(unconnected.written.at(-1)?.map((server) => server.name)).toEqual(["seatd_owned_schedules"]);
  expect(unconnected.logs.join("\n")).toContain("agy had not connected every MCP server");

  const connected = folderWorld({ isConnecting: true, isScheduleOwner: true });
  await runLines(connected.deps, [bare]);
  expect(connected.logs.join("\n")).not.toContain("had not connected");
  expect(callsOf(connected.agy, "session/cancel")).toHaveLength(1);
});

test("a server agy's own config already names stays agy's own: it is not written to the folder and not waited for", async () => {
  const world = folderWorld({
    isConnecting: true,
    ownMcpServers: [{ name: "exa", transport: "http", isDisabled: false }],
  });
  const init = controlLine("init-1", {
    subtype: "initialize",
    sdkMcpServers: ["ccd_session"],
    mcpServers: { exa: { type: "http", url: "https://mcp.example.test/exa", headers: {} } },
  });
  await runLines(world.deps, [init]);

  expect(world.written.at(-1)?.map((server) => server.name)).toEqual(["ccd_session"]);
  expect(world.logs.join("\n")).not.toContain("had not connected");
  expect(callsOf(world.agy, "session/cancel")).toHaveLength(1);
  expect(appendOf(callsOf(world.agy, "session/resume").at(-1))).toContain(
    "### Server `exa`\n\nYour own configuration has an MCP server of this name, and that one is the server your calls reach",
  );
});

test("a server whose name agy takes no calls under is registered and named as Desktop writes it in a tool's name", async () => {
  const world = folderWorld({ isConnecting: true });
  await runLines(world.deps, [initLine(["ccd_session", "Claude Browser"])]);

  const brief = appendOf(callsOf(world.agy, "session/resume").at(-1));
  expect(brief).toContain("### Server `Claude_Browser`");
  expect(brief).not.toContain("`Claude Browser`");
  expect(world.logs.join("\n")).not.toContain("had not connected");
});

test("an MCP folder that cannot be written fails the open, and the server change, with its reason", async () => {
  const unopened = folderWorld({ isConnecting: true, writesTaken: 0 });
  await runLines(unopened.deps, [initLine()]);
  expect(findControlReply(unopened.harness.emitted, "init-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("ENOSPC: no space left on device") },
  });
  expect(callsOf(unopened.agy, "session/prompt")).toEqual([]);

  const changed = folderWorld({ isConnecting: true, writesTaken: 1 });
  const change = controlLine("set-1", {
    subtype: "mcp_set_servers",
    sdkMcpServers: ["ccd_session", "ccd_view"],
  });
  await runLines(changed.deps, [initLine(), change]);
  expect(findControlReply(changed.harness.emitted, "init-1")).toMatchObject({
    response: { subtype: "success" },
  });
  expect(findControlReply(changed.harness.emitted, "set-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("ENOSPC: no space left on device") },
  });
  expect(appendOf(callsOf(changed.agy, "session/resume").at(-1))).not.toContain("### Server `ccd_view`");
});
