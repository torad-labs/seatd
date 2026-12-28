import { expect, test } from "bun:test";
import { createMirrorWorld } from "./_agy-mirror-world.ts";
import type { AcpSessionMapping, JsonRecord, JsonValue } from "./acp.types.ts";
import { isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";
import { syncAgySessionsOnce } from "./agy-mirror.service.ts";
import type { AgyConversationSummary, AgyMirrorStats } from "./agy-mirror.types.ts";

const EXPECTED_COMBINED_LINES = 3;
const EXPECTED_AFTER_DESKTOP_AND_CLI = 5;
const LARGE_LINE_BYTES = 100_000;
const USER_TAG = "USER_REQUEST";

function wrapUser(body: string): string {
  return `<${USER_TAG}>\n${body}\n</${USER_TAG}>`;
}

function stepLine(entries: readonly (readonly [string, JsonValue | undefined])[]): string {
  return JSON.stringify(wireObject(entries));
}

function parsedLinesOf(raw: string | undefined): readonly JsonRecord[] {
  return (raw ?? "")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      if (isJsonRecord(parsed)) {
        return parsed;
      }
      return {};
    });
}

function userStepLine(createdAt: string, text: string): string {
  return `${stepLine([
    ["source", "USER_EXPLICIT"],
    ["type", "USER_INPUT"],
    ["created_at", createdAt],
    ["content", wrapUser(text)],
  ])}\n`;
}

function summaryOf(
  conversationId: string,
  title: string,
  workspacePath = "/workspace/seatd",
  stepCount = 1,
): AgyConversationSummary {
  return { conversationId, title, stepCount, workspaceUris: JSON.stringify([`file://${workspacePath}`]) };
}

test("mirrors brand-new agy sessions with title and acp-map, and propagates title renames once", async () => {
  const agyLog = `${userStepLine("2026-11-22T20:00:00Z", "Hello agy")}${stepLine([
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["created_at", "2026-11-22T20:00:02Z"],
    ["model", "gemini-4-neon-high"],
    ["content", "Hi there!"],
  ])}\n`;
  const conversations: AgyConversationSummary[] = [
    summaryOf("agy-new-1", "Fresh CLI Chat", "/workspace/app", 2),
  ];
  const world = createMirrorWorld({ conversations, agyLogs: new Map([["agy-new-1", agyLog]]) });
  const idleStats = { scanned: 1, mirrored: 0, appendedLines: 0, skippedActive: 0, skippedElsewhere: 0 };

  expect(await syncAgySessionsOnce(world.deps)).toEqual({
    scanned: 1,
    mirrored: 1,
    appendedLines: EXPECTED_COMBINED_LINES,
    skippedActive: 0,
    skippedElsewhere: 0,
  });
  expect(world.sessionMaps.get("agy-new-1")?.agySessionId).toBe("agy-new-1");
  expect(await syncAgySessionsOnce(world.deps)).toEqual(idleStats);

  // Desktop opened the session since and its bridge moved the cursor: a pass that only renames leaves that map alone.
  const bridgeMap: AcpSessionMapping = { agySessionId: "agy-new-1", lastSyncedUuid: "desktop-row-9" };
  world.sessionMaps.set("agy-new-1", bridgeMap);
  conversations[0] = summaryOf("agy-new-1", "Renamed Chat", "/workspace/app", 2);
  expect(await syncAgySessionsOnce(world.deps)).toEqual({
    scanned: 1,
    mirrored: 1,
    appendedLines: 1,
    skippedActive: 0,
    skippedElsewhere: 0,
  });
  const writesAfterRename = world.cursorWrites();
  expect(world.claudeLogs.get("agy-new-1")).toContain('"customTitle":"Renamed Chat"');
  expect(world.sessionMaps.get("agy-new-1")).toEqual(bridgeMap);
  expect(await syncAgySessionsOnce(world.deps)).toEqual(idleStats);
  expect(world.cursorWrites()).toBe(writesAfterRename);
});

test("a large Desktop turn advances the mirror cursor without duplicating or forking the next CLI turn", async () => {
  const initialAgy = userStepLine("2026-11-22T19:00:00Z", "CLI turn 1");
  const agyLogs = new Map([["shared-h1", initialAgy]]);
  const world = createMirrorWorld({ conversations: [summaryOf("shared-h1", "Shared Chat")], agyLogs });

  await syncAgySessionsOnce(world.deps);
  const firstUuid = world.cursors.get("shared-h1")?.lastSyncedUuid;
  expect(firstUuid).not.toBeNull();

  const desktopTurn = JSON.stringify({
    parentUuid: firstUuid,
    type: "user",
    uuid: "desk-turn-2",
    timestamp: "2026-11-22T19:05:00Z",
    message: { role: "user", content: "x".repeat(LARGE_LINE_BYTES) },
  });
  world.claudeLogs.set("shared-h1", `${world.claudeLogs.get("shared-h1") ?? ""}${desktopTurn}\n`);
  agyLogs.set("shared-h1", `${initialAgy}${userStepLine("2026-11-22T19:05:00Z", "Desktop turn 2")}`);

  const afterDesktop = await syncAgySessionsOnce(world.deps);
  expect(afterDesktop).toEqual({
    scanned: 1,
    mirrored: 0,
    appendedLines: 0,
    skippedActive: 0,
    skippedElsewhere: 0,
  });
  expect(world.cursors.get("shared-h1")?.lastSyncedUuid).toBe("desk-turn-2");

  agyLogs.set(
    "shared-h1",
    `${agyLogs.get("shared-h1") ?? ""}${userStepLine("2026-11-22T19:10:00Z", "CLI turn 3")}`,
  );
  const afterCli = await syncAgySessionsOnce(world.deps);
  expect(afterCli).toEqual({
    scanned: 1,
    mirrored: 1,
    appendedLines: 1,
    skippedActive: 0,
    skippedElsewhere: 0,
  });
  const records = parsedLinesOf(world.claudeLogs.get("shared-h1"));
  const userMessages = records.filter((entry) => stringField(entry, "type") === "user");
  expect(userMessages).toHaveLength(EXPECTED_COMBINED_LINES);
  expect(userMessages.at(-1)?.parentUuid).toBe("desk-turn-2");
  expect(userMessages.at(-1)?.message).toMatchObject({ content: "CLI turn 3" });
  expect(records.length).toBeLessThanOrEqual(EXPECTED_AFTER_DESKTOP_AND_CLI);
});

test("re-baselines cleanly with a warning when an agy transcript shrinks below the cursor offset", async () => {
  const longAgy = `${userStepLine("2026-11-22T19:00:00Z", "Original long turn with extra padding text")}${stepLine(
    [
      ["source", "MODEL"],
      ["type", "PLANNER_RESPONSE"],
      ["created_at", "2026-11-22T19:00:02Z"],
      ["content", "Original answer with plenty of bytes"],
    ],
  )}\n`;
  const agyLogs = new Map([["trunc-1", longAgy]]);
  const world = createMirrorWorld({
    conversations: [summaryOf("trunc-1", "Trunc", "/workspace/s", 2)],
    agyLogs,
  });
  await syncAgySessionsOnce(world.deps);
  agyLogs.set("trunc-1", userStepLine("2026-11-22T19:10:00Z", "Short"));
  const synced = await syncAgySessionsOnce(world.deps);
  expect(synced.appendedLines).toBe(1);
  expect(world.warnings.some((entry) => entry.includes("shrank"))).toBe(true);
});

const DESKTOP_SESSION = "desktop-claude-id";
const HELD_CONVERSATION = "agy-mapped-id";
/** The session's map as its bridge left it: the hand-over cursor names a row of the session's own transcript. */
const BRIDGE_MAP: AcpSessionMapping = {
  agySessionId: HELD_CONVERSATION,
  lastSyncedUuid: "desktop-uuid-1",
  hasPinnedServers: false,
};
const NOTHING_NEW: AgyMirrorStats = {
  scanned: 1,
  mirrored: 0,
  appendedLines: 0,
  skippedActive: 0,
  skippedElsewhere: 0,
};
const LEFT_ALONE: AgyMirrorStats = { ...NOTHING_NEW, skippedElsewhere: 1 };

/** A transcript holding one row, `uuid`, of a turn the Desktop session took, saying `content`. */
function desktopTranscript(uuid: string, content = "Desktop turn"): string {
  const row = {
    parentUuid: null,
    type: "user",
    uuid,
    sessionId: DESKTOP_SESSION,
    timestamp: "2026-11-22T20:00:00Z",
    message: { role: "user", content },
  };
  return `${JSON.stringify(row)}\n`;
}

/**
 * A closed Desktop session holding a conversation in which `agy` then took a turn of its own from the CLI.
 * `inAgyFolder` is what the folder of `agy`'s workspace holds under the session's id.
 */
function closedDesktopSession(inAgyFolder: string | undefined): ReturnType<typeof createMirrorWorld> {
  const claudeLogs = new Map<string, string>();
  if (inAgyFolder !== undefined) {
    claudeLogs.set(DESKTOP_SESSION, inAgyFolder);
  }
  const desktopTurn = userStepLine("2026-11-22T20:00:00Z", "Desktop turn");
  const cliTurn = userStepLine("2026-11-22T20:05:00Z", "Later CLI turn");
  return createMirrorWorld({
    conversations: [summaryOf(HELD_CONVERSATION, "Mapped Session")],
    agyLogs: new Map([[HELD_CONVERSATION, `${desktopTurn}${cliTurn}`]]),
    claudeLogs,
    sessionMaps: new Map([[DESKTOP_SESSION, BRIDGE_MAP]]),
    targetIds: new Map([[HELD_CONVERSATION, DESKTOP_SESSION]]),
  });
}

function userRowsOf(world: ReturnType<typeof createMirrorWorld>): readonly JsonRecord[] {
  return parsedLinesOf(world.claudeLogs.get(DESKTOP_SESSION)).filter(
    (entry) => stringField(entry, "type") === "user",
  );
}

test("a closed Desktop session's conversation is mirrored only into the session's own transcript, and moves its cursor only there", async () => {
  // The folder of agy's workspace holds the session's own transcript: the CLI turn joins it, under the session's id.
  const own = closedDesktopSession(desktopTranscript("desktop-uuid-1"));
  expect(await syncAgySessionsOnce(own.deps)).toEqual({ ...NOTHING_NEW, mirrored: 1, appendedLines: 2 });
  expect(own.claudeLogs.has(HELD_CONVERSATION)).toBe(false);
  expect(userRowsOf(own)).toHaveLength(2);
  expect(userRowsOf(own).at(-1)?.parentUuid).toBe("desktop-uuid-1");
  // The cursor names the row the mirror appended, which that transcript holds: agy is not handed its own turn back.
  // What the map knew of the conversation's servers is kept.
  expect(own.sessionMaps.get(DESKTOP_SESSION)).toEqual({
    agySessionId: HELD_CONVERSATION,
    lastSyncedUuid: stringField(userRowsOf(own).at(-1), "uuid") ?? null,
    hasPinnedServers: false,
  });
  expect(await syncAgySessionsOnce(own.deps)).toEqual(NOTHING_NEW);
  expect(userRowsOf(own)).toHaveLength(2);

  // The session's own transcript is in another folder: agy's holds none under its id, or a copy an earlier mirror
  // began, which lacks the row the cursor names. Nothing is written, however often the mirror passes.
  const absent = closedDesktopSession(undefined);
  const copied = closedDesktopSession(desktopTranscript("copy-uuid-1"));
  for (const [label, world, inAgyFolder] of [
    ["no transcript in agy's folder", absent, undefined],
    ["an earlier mirror's copy in agy's folder", copied, desktopTranscript("copy-uuid-1")],
  ] as const) {
    expect(await syncAgySessionsOnce(world.deps), label).toEqual(LEFT_ALONE);
    expect(await syncAgySessionsOnce(world.deps), `${label}, again`).toEqual(LEFT_ALONE);
    expect(world.claudeLogs.get(DESKTOP_SESSION), label).toBe(inAgyFolder);
    expect(world.claudeLogs.has(HELD_CONVERSATION), label).toBe(false);
    expect(world.sessionMaps.get(DESKTOP_SESSION), label).toEqual(BRIDGE_MAP);
    expect(world.cursors.has(HELD_CONVERSATION), label).toBe(false);
  }

  // Late: the session's own transcript comes to agy's folder, and the turn left alone until then is mirrored into it.
  // Another model wrote much after the row the cursor names, which the transcript's tail no longer holds.
  const muchSince = desktopTranscript("desktop-uuid-2", "x".repeat(LARGE_LINE_BYTES));
  absent.claudeLogs.set(DESKTOP_SESSION, `${desktopTranscript("desktop-uuid-1")}${muchSince}`);
  expect(await syncAgySessionsOnce(absent.deps)).toMatchObject({ mirrored: 1, skippedElsewhere: 0 });
  expect(userRowsOf(absent).at(-1)?.message).toMatchObject({ content: "Later CLI turn" });
});

test("isolates per-conversation mirror errors so healthy siblings still sync in the same pass", async () => {
  const healthyLog = userStepLine("2026-11-22T21:00:00Z", "Healthy turn");
  const world = createMirrorWorld({
    conversations: [summaryOf("agy-broken", "Broken Chat"), summaryOf("agy-healthy", "Healthy Chat")],
    agyLogs: new Map([
      ["agy-broken", userStepLine("2026-11-22T20:00:00Z", "Broken turn")],
      ["agy-healthy", healthyLog],
    ]),
  });
  const baseReadChunk = world.deps.readAgyTranscriptChunk;
  const stats = await syncAgySessionsOnce({
    ...world.deps,
    readAgyTranscriptChunk: (conversationId: string, byteOffset: number) => {
      if (conversationId === "agy-broken") {
        return Promise.reject(new Error("corrupt transcript shard"));
      }
      return baseReadChunk(conversationId, byteOffset);
    },
  });

  expect(stats).toEqual({ scanned: 2, mirrored: 1, appendedLines: 2, skippedActive: 0, skippedElsewhere: 0 });
  expect(world.claudeLogs.get("agy-healthy")).toContain("Healthy turn");
  expect(world.warnings.some((line) => line.includes("agy-broken") && line.includes("corrupt"))).toBe(true);
});
