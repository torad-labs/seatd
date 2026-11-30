import { expect, test } from "bun:test";
import { createMirrorWorld } from "./_agy-mirror-world.ts";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";
import { syncAgySessionsOnce } from "./agy-mirror.service.ts";
import type { AgyConversationSummary } from "./agy-mirror.types.ts";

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
  const idleStats = { scanned: 1, mirrored: 0, appendedLines: 0, skippedActive: 0 };

  expect(await syncAgySessionsOnce(world.deps)).toEqual({
    scanned: 1,
    mirrored: 1,
    appendedLines: EXPECTED_COMBINED_LINES,
    skippedActive: 0,
  });
  expect(world.sessionMaps.get("agy-new-1")?.agySessionId).toBe("agy-new-1");
  expect(await syncAgySessionsOnce(world.deps)).toEqual(idleStats);

  conversations[0] = summaryOf("agy-new-1", "Renamed Chat", "/workspace/app", 2);
  expect(await syncAgySessionsOnce(world.deps)).toEqual({
    scanned: 1,
    mirrored: 1,
    appendedLines: 1,
    skippedActive: 0,
  });
  const writesAfterRename = world.cursorWrites();
  expect(world.claudeLogs.get("agy-new-1")).toContain('"customTitle":"Renamed Chat"');
  expect(await syncAgySessionsOnce(world.deps)).toEqual(idleStats);
  expect(world.cursorWrites()).toBe(writesAfterRename);
});

test("re-baselines from Claude tail after Desktop resumes a mirrored session so turns never duplicate or fork", async () => {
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
    message: { role: "user", content: "Desktop turn 2" },
  });
  world.claudeLogs.set("shared-h1", `${world.claudeLogs.get("shared-h1") ?? ""}${desktopTurn}\n`);
  agyLogs.set("shared-h1", `${initialAgy}${userStepLine("2026-11-22T19:05:00Z", "Desktop turn 2")}`);

  const afterDesktop = await syncAgySessionsOnce(world.deps);
  expect(afterDesktop).toEqual({ scanned: 1, mirrored: 0, appendedLines: 0, skippedActive: 0 });
  expect(world.cursors.get("shared-h1")?.lastSyncedUuid).toBe("desk-turn-2");

  agyLogs.set(
    "shared-h1",
    `${agyLogs.get("shared-h1") ?? ""}${userStepLine("2026-11-22T19:10:00Z", "CLI turn 3")}`,
  );
  const afterCli = await syncAgySessionsOnce(world.deps);
  expect(afterCli).toEqual({ scanned: 1, mirrored: 1, appendedLines: 1, skippedActive: 0 });
  const records = parsedLinesOf(world.claudeLogs.get("shared-h1"));
  const userMessages = records.filter((entry) => stringField(entry, "type") === "user");
  expect(userMessages).toHaveLength(EXPECTED_COMBINED_LINES);
  expect(userMessages.at(-1)?.parentUuid).toBe("desk-turn-2");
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

test("grows tail read past 64 KiB when Desktop's latest line is huge so the uuid chain and watermark hold", async () => {
  const initialAgy = userStepLine("2026-11-22T19:00:00Z", "Turn 1");
  const agyLogs = new Map([["big-tail-1", initialAgy]]);
  const world = createMirrorWorld({ conversations: [summaryOf("big-tail-1", "Large Line")], agyLogs });
  await syncAgySessionsOnce(world.deps);
  const firstUuid = world.cursors.get("big-tail-1")?.lastSyncedUuid;
  expect(firstUuid).not.toBeNull();
  const hugeDesktopTurn = JSON.stringify({
    parentUuid: firstUuid,
    type: "user",
    uuid: "desk-huge-2",
    timestamp: "2026-11-22T19:05:00Z",
    message: { role: "user", content: "x".repeat(LARGE_LINE_BYTES) },
  });
  world.claudeLogs.set("big-tail-1", `${world.claudeLogs.get("big-tail-1") ?? ""}${hugeDesktopTurn}\n`);
  agyLogs.set(
    "big-tail-1",
    `${initialAgy}${userStepLine("2026-11-22T19:05:00Z", "Desktop huge turn")}${userStepLine("2026-11-22T19:10:00Z", "CLI turn 3")}`,
  );
  const synced = await syncAgySessionsOnce(world.deps);
  expect(synced).toEqual({ scanned: 1, mirrored: 1, appendedLines: 1, skippedActive: 0 });
  const userRecords = parsedLinesOf(world.claudeLogs.get("big-tail-1")).filter(
    (entry) => stringField(entry, "type") === "user",
  );
  expect(userRecords).toHaveLength(EXPECTED_COMBINED_LINES);
  expect(userRecords.at(-1)?.parentUuid).toBe("desk-huge-2");
});

test("routes closed or swapped Desktop sessions via persistent reverse acp-map instead of creating duplicate transcripts", async () => {
  const existingClaudeLine = JSON.stringify({
    parentUuid: null,
    type: "user",
    uuid: "desktop-uuid-1",
    sessionId: "desktop-claude-id",
    timestamp: "2026-11-22T20:00:00Z",
    message: { role: "user", content: "Desktop turn" },
  });
  const agyLog = `${userStepLine("2026-11-22T20:00:00Z", "Desktop turn")}${userStepLine("2026-11-22T20:05:00Z", "Later CLI turn")}`;
  const world = createMirrorWorld({
    conversations: [summaryOf("agy-mapped-id", "Mapped Session")],
    agyLogs: new Map([["agy-mapped-id", agyLog]]),
    claudeLogs: new Map([["desktop-claude-id", `${existingClaudeLine}\n`]]),
    targetIds: new Map([["agy-mapped-id", "desktop-claude-id"]]),
  });
  const synced = await syncAgySessionsOnce(world.deps);
  expect(synced).toEqual({ scanned: 1, mirrored: 1, appendedLines: 2, skippedActive: 0 });
  expect(world.claudeLogs.has("agy-mapped-id")).toBe(false);
  const users = parsedLinesOf(world.claudeLogs.get("desktop-claude-id")).filter(
    (entry) => stringField(entry, "type") === "user",
  );
  expect(users).toHaveLength(2);
  expect(users.at(-1)?.parentUuid).toBe("desktop-uuid-1");
  expect(world.sessionMaps.get("desktop-claude-id")?.agySessionId).toBe("agy-mapped-id");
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

  expect(stats).toEqual({ scanned: 2, mirrored: 1, appendedLines: 2, skippedActive: 0 });
  expect(world.claudeLogs.get("agy-healthy")).toContain("Healthy turn");
  expect(world.warnings.some((line) => line.includes("agy-broken") && line.includes("corrupt"))).toBe(true);
});
