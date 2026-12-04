import { expect, test } from "bun:test";
import { callsOf, promptTextOf } from "./_acp-brief-scene.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  parsedRecord,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import type { AcpAnswer, AcpMcpServer, AcpSessionDeps, AcpSessionMapping, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * `agy` keeps the MCP servers a conversation was handed at `session/new` for the conversation's whole life, across
 * processes, and a `session/resume` that names none leaves them standing, while a resume that names a server stands in
 * for it in that process (seen in agy 1.5.22's own conversation store, December 2026). A conversation created by a
 * build that sent the servers over ACP holds the loopback address of a launcher long gone; resumed by one that
 * registers them in its MCP folder, and so names none on the resume, its calls go to that dead address. Such a
 * conversation, and one no record says was created without servers, goes on in a new `agy` conversation handed the
 * transcript; the Claude side of the session stays as it was.
 */

const DESKTOP_SESSION = "claude-sess-1";
const OLD_AGY = "agy-old-1";
const NEW_AGY = "agy-new-1";
const DEAD_URL = "http://127.0.0.1:44829/mcp/ccd_turn";
const PRIOR_TRANSCRIPT = [
  JSON.stringify({
    type: "user",
    uuid: "prior-u1",
    parentUuid: null,
    sessionId: DESKTOP_SESSION,
    message: { role: "user", content: "We are shipping seatd." },
  }),
  JSON.stringify({
    type: "assistant",
    uuid: "prior-a1",
    parentUuid: "prior-u1",
    sessionId: DESKTOP_SESSION,
    message: { role: "assistant", content: [{ type: "text", text: "Release notes drafted." }] },
  }),
].join("\n");

/** What `agy` keeps of each conversation it knows: the servers it was handed when it was created. */
type AgyConversations = Map<string, readonly JsonRecord[]>;

interface PinnedWorld {
  readonly agy: FakeAgy;
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly deps: AcpSessionDeps;
  readonly conversations: AgyConversations;
  readonly logs: string[];
}

/** An `agy` that knows the conversations in `conversations` and records the servers of each one it creates. */
function pinningAgy(conversations: AgyConversations): FakeAgy {
  return createFakeAgy((method, params): AcpAnswer => {
    if (method === "initialize") {
      return { kind: "result", result: {} };
    }
    const sessionId = stringField(params, "sessionId");
    if (method === "session/resume") {
      if (sessionId === undefined || !conversations.has(sessionId)) {
        return { kind: "refused", code: -32_004, message: "session not found" };
      }
      return { kind: "result", result: { ...ROSTER_RESULT, sessionId } };
    }
    if (method === "session/new") {
      conversations.set(NEW_AGY, arrayField(params, "mcpServers").filter(isJsonRecord));
      return { kind: "result", result: { ...ROSTER_RESULT, sessionId: NEW_AGY } };
    }
    if (method === "session/prompt") {
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

function pinnedWorld(options: {
  readonly mapping: AcpSessionMapping | undefined;
  /** The servers `agy` holds for the old conversation, from when it was created. */
  readonly pinned: readonly JsonRecord[];
  /** Whether the session's servers go to `agy`'s MCP folder (`--acp-mcp-folder`, on by default) or over ACP. */
  readonly hasMcpFolder: boolean;
}): PinnedWorld {
  const conversations: AgyConversations = new Map([[OLD_AGY, options.pinned]]);
  const agy = pinningAgy(conversations);
  const initialMappings = new Map<string, AcpSessionMapping>();
  if (options.mapping !== undefined) {
    initialMappings.set(DESKTOP_SESSION, options.mapping);
  }
  const harness = createSessionHarness({
    argv: [`--resume=${DESKTOP_SESSION}`, "--model=claude-antigravity--gem-4-neon"],
    agy,
    existingTranscript: PRIOR_TRANSCRIPT,
    initialMappings,
  });
  const logs: string[] = [];
  const deps: AcpSessionDeps = {
    ...harness.deps,
    log: (line: string): void => {
      logs.push(line);
    },
    ...(options.hasMcpFolder && {
      agyRegistration: { write: (_servers: readonly AcpMcpServer[]): void => undefined },
      mcpGateMs: 1,
    }),
  };
  return { agy, harness, deps, conversations, logs };
}

async function runTurn(world: PinnedWorld, text: string): Promise<void> {
  const stdin = createLineStream();
  const running = runAcpSession(world.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["ccd_turn"] }));
  stdin.push({ type: "user", uuid: `u-${text}`, message: { role: "user", content: text } });
  stdin.end();
  await running;
}

/** What Desktop sees of the session: the id of its init line and of every line written to its transcript. */
function claudeSessionIdsOf(world: PinnedWorld): readonly (string | undefined)[] {
  const init = world.harness.emitted.find((line) => line.type === "system" && line.subtype === "init");
  return [
    stringField(init, "session_id"),
    ...world.harness.transcriptLines.map((line) => stringField(parsedRecord(line), "sessionId")),
  ];
}

const PINNED_SERVER: JsonRecord = { name: "ccd_turn", type: "http", url: DEAD_URL, headers: [] };

test("a conversation created holding Desktop's servers goes on in a new agy conversation handed the transcript, the Claude session unchanged", async () => {
  const world = pinnedWorld({
    mapping: { agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1", hasPinnedServers: true },
    pinned: [PINNED_SERVER],
    hasMcpFolder: true,
  });
  await runTurn(world, "Ship it");

  expect(callsOf(world.agy, "session/resume").map((call) => call.sessionId)).not.toContain(OLD_AGY);
  expect(callsOf(world.agy, "session/new")).toHaveLength(1);
  // The new conversation holds no server of its own: the folder serves them, at this launcher's address.
  expect(world.conversations.get(NEW_AGY)).toEqual([]);
  const typed = callsOf(world.agy, "session/prompt").map(promptTextOf).at(-1) ?? "";
  expect(typed).toContain("We are shipping seatd.");
  expect(typed).toContain("Release notes drafted.");
  expect(typed).toContain("Ship it");
  expect(new Set(claudeSessionIdsOf(world))).toEqual(new Set([DESKTOP_SESSION]));
  expect(stringField(parsedRecord(world.harness.transcriptLines[0]), "parentUuid")).toBe("prior-a1");
  expect(world.logs).toContain(
    `seatd-pipe: ${DESKTOP_SESSION} was not resumed in agy (its conversation ${OLD_AGY} holds MCP servers from the launcher that created it, which this one cannot replace); its transcript is handed over as text`,
  );
  expect(world.harness.sessionMappings.get(DESKTOP_SESSION)).toEqual({
    agySessionId: NEW_AGY,
    lastSyncedUuid: "u-Ship it",
    hasPinnedServers: false,
  });
});

test("a conversation no record says was created without servers goes on in a new agy conversation too", async () => {
  const world = pinnedWorld({
    mapping: { agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1" },
    pinned: [PINNED_SERVER],
    hasMcpFolder: true,
  });
  await runTurn(world, "Ship it");

  expect(callsOf(world.agy, "session/resume").map((call) => call.sessionId)).not.toContain(OLD_AGY);
  expect(callsOf(world.agy, "session/new")).toHaveLength(1);
  expect(callsOf(world.agy, "session/prompt").map(promptTextOf).at(-1)).toContain("We are shipping seatd.");
  expect(new Set(claudeSessionIdsOf(world))).toEqual(new Set([DESKTOP_SESSION]));
  expect(world.harness.sessionMappings.get(DESKTOP_SESSION)?.agySessionId).toBe(NEW_AGY);
});

test("a conversation created without servers is resumed as it always was, with only the turns since its last", async () => {
  const world = pinnedWorld({
    mapping: { agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1", hasPinnedServers: false },
    pinned: [],
    hasMcpFolder: true,
  });
  await runTurn(world, "Ship it");

  expect(callsOf(world.agy, "session/resume").map((call) => call.sessionId)).toContain(OLD_AGY);
  expect(callsOf(world.agy, "session/new")).toEqual([]);
  const typed = callsOf(world.agy, "session/prompt").map(promptTextOf).at(-1) ?? "";
  expect(typed).toContain("Ship it");
  expect(typed).not.toContain("We are shipping seatd.");
  expect(new Set(claudeSessionIdsOf(world))).toEqual(new Set([DESKTOP_SESSION]));
  expect(world.harness.sessionMappings.get(DESKTOP_SESSION)).toEqual({
    agySessionId: OLD_AGY,
    lastSyncedUuid: "u-Ship it",
    hasPinnedServers: false,
  });
});

test("without an MCP folder the servers go on every resume, so even a conversation that holds old ones is resumed", async () => {
  const world = pinnedWorld({
    mapping: { agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1", hasPinnedServers: true },
    pinned: [PINNED_SERVER],
    hasMcpFolder: false,
  });
  await runTurn(world, "Ship it");

  const resumed = callsOf(world.agy, "session/resume").find((call) => call.sessionId === OLD_AGY);
  expect(
    arrayField(resumed, "mcpServers")
      .filter(isJsonRecord)
      .map((server) => stringField(server, "name")),
  ).toEqual(["ccd_turn"]);
  expect(callsOf(world.agy, "session/new")).toEqual([]);
  expect(world.harness.sessionMappings.get(DESKTOP_SESSION)).toEqual({
    agySessionId: OLD_AGY,
    lastSyncedUuid: "u-Ship it",
    hasPinnedServers: true,
  });
});

test("after the handoff the session's next launch resumes the new conversation with no second handoff", async () => {
  const first = pinnedWorld({
    mapping: { agySessionId: OLD_AGY, lastSyncedUuid: "prior-a1", hasPinnedServers: true },
    pinned: [PINNED_SERVER],
    hasMcpFolder: true,
  });
  await runTurn(first, "Ship it");
  const handedOver = first.harness.sessionMappings.get(DESKTOP_SESSION);

  const conversations: AgyConversations = new Map(first.conversations);
  const agy = pinningAgy(conversations);
  const harness = createSessionHarness({
    argv: [`--resume=${DESKTOP_SESSION}`, "--model=claude-antigravity--gem-4-neon"],
    agy,
    // The transcript as the first launch left it, its turn among it.
    existingTranscript: [PRIOR_TRANSCRIPT, ...first.harness.transcriptLines].join("\n"),
    initialMappings: new Map([[DESKTOP_SESSION, handedOver ?? { agySessionId: "", lastSyncedUuid: null }]]),
  });
  const second: PinnedWorld = {
    agy,
    harness,
    conversations,
    logs: [],
    deps: {
      ...harness.deps,
      agyRegistration: { write: (_servers: readonly AcpMcpServer[]): void => undefined },
      mcpGateMs: 1,
    },
  };
  await runTurn(second, "And again");

  expect(callsOf(agy, "session/resume").map((call) => call.sessionId)).toContain(NEW_AGY);
  expect(callsOf(agy, "session/new")).toEqual([]);
  expect(callsOf(agy, "session/prompt").map(promptTextOf).at(-1)).not.toContain("We are shipping seatd.");
});
