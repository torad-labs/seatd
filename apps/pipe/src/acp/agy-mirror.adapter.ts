import { type AgyState, agySummariesPath } from "../adapters/agy-state/agy-state.adapter.ts";
import { readAgyConversationSummaries } from "../adapters/agy-state/agy-summaries.sqlite.ts";
import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import type { AcpSessionMapping } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { claudeProjectFolderOf, DEFAULT_VERSION } from "./acp-args.policy.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import {
  claudeConfigDirOf,
  claudeSessionsDirOf,
  claudeTranscriptPathOf,
  createSessionMapStore,
} from "./acp-files.adapter.ts";
import { arrayField, isJsonRecord, numberField, stringField } from "./acp-json.policy.ts";
import { resolveInstalledClaudeVersion } from "./acp-version.adapter.ts";
import { runSequentialWatchLoop, syncAgySessionsOnce } from "./agy-mirror.service.ts";
import type { AgyChunkRead, AgyMirrorCursor, AgyMirrorDeps } from "./agy-mirror.types.ts";
import { readActiveOwnedSessions, readAgyToClaudeMap } from "./agy-mirror-ownership.adapter.ts";

/*
 * Bun-native adapter for `seatd-pipe --sync-agy [--watch]`: reads root conversations from
 * `~/.gemini/antigravity-cli/conversation_summaries.db`, streams incremental chunks from
 * `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`, and appends them via
 * O_APPEND into the shared `~/.claude/projects/<slug>/<id>.jsonl` + `acp-map-<id>.json` tree.
 */

const SAFE_ID_PATTERN = /[^a-zA-Z0-9._-]/gu;
const WATCH_INTERVAL_MS = 5000;
const CURSOR_PREFIX = "agy-mirror-";
const NEWLINE_BYTE = 0x0a;
const decoder = new TextDecoder();

function safeIdOf(id: string): string {
  return id.replace(SAFE_ID_PATTERN, "_");
}

function logWarning(message: string): void {
  process.stderr.write(`[seatd-pipe --sync-agy] ${message}\n`);
}

const EXPECTED_STAT_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"]);

async function isExistingDirectory(cwd: string): Promise<boolean> {
  try {
    return (await Bun.file(cwd).stat()).isDirectory();
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === undefined || !EXPECTED_STAT_CODES.has(code)) {
      logWarning(`could not stat workspace ${cwd}: ${describeError(error)}`);
    }
    return false;
  }
}

async function readTranscriptChunk(
  agy: AgyState,
  options: { readonly conversationId: string; readonly byteOffset: number },
): Promise<AgyChunkRead | undefined> {
  const slice = await agy.readTranscript(options.conversationId, { from: options.byteOffset });
  if (slice === undefined) {
    return undefined;
  }
  const { bytes } = slice;
  const lastNewline = bytes.lastIndexOf(NEWLINE_BYTE);
  if (lastNewline === -1) {
    return undefined;
  }
  return {
    chunk: decoder.decode(bytes.subarray(0, lastNewline)),
    nextByteOffset: options.byteOffset + lastNewline + 1,
  };
}

async function readCursorFile(
  sessionsDir: string | undefined,
  conversationId: string,
): Promise<AgyMirrorCursor | undefined> {
  if (sessionsDir === undefined) {
    return undefined;
  }
  const path = `${sessionsDir}/${CURSOR_PREFIX}${safeIdOf(conversationId)}.json`;
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return undefined;
  }
  try {
    const parsed: unknown = await file.json();
    if (!isJsonRecord(parsed)) {
      return undefined;
    }
    const byteOffset = numberField(parsed, "byteOffset");
    if (byteOffset === undefined) {
      return undefined;
    }
    return {
      byteOffset,
      lastTitle: stringField(parsed, "lastTitle") ?? "",
      lastSyncedUuid: stringField(parsed, "lastSyncedUuid") ?? null,
      pendingToolIds: arrayField(parsed, "pendingToolIds").filter(
        (entry): entry is string => typeof entry === "string",
      ),
    };
  } catch (error) {
    logWarning(`failed to read cursor ${path}: ${String(error)}`);
    return undefined;
  }
}

async function readClaudeTranscriptFile(
  configDir: string | undefined,
  options: { readonly cwd: string; readonly sessionId: string; readonly tailBytes?: number | undefined },
): Promise<string | undefined> {
  const path = claudeTranscriptPathOf(configDir, {
    projectSlug: claudeProjectFolderOf(options.cwd),
    sessionId: options.sessionId,
  });
  if (path === undefined) {
    return undefined;
  }
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return undefined;
  }
  try {
    if (options.tailBytes !== undefined && file.size > options.tailBytes) {
      const slice = await file.slice(file.size - options.tailBytes, file.size).text();
      const firstNewline = slice.indexOf("\n");
      if (firstNewline === -1) {
        return slice;
      }
      return slice.slice(firstNewline + 1);
    }
    return await file.text();
  } catch (error) {
    logWarning(`failed to read transcript ${path}: ${String(error)}`);
    throw error;
  }
}

function appendTranscriptLines(
  target: { readonly configDir: string | undefined; readonly cwd: string; readonly sessionId: string },
  lines: readonly string[],
): Promise<void> {
  const path = claudeTranscriptPathOf(target.configDir, {
    projectSlug: claudeProjectFolderOf(target.cwd),
    sessionId: target.sessionId,
  });
  if (path !== undefined && lines.length > 0) {
    appendFileTextSync(path, `${lines.join("\n")}\n`);
  }
  return Promise.resolve();
}

function writeCursorFile(
  sessionsDir: string | undefined,
  options: { readonly conversationId: string; readonly cursor: AgyMirrorCursor },
): Promise<void> {
  if (sessionsDir !== undefined) {
    replacePrivateFileSync(
      `${sessionsDir}/${CURSOR_PREFIX}${safeIdOf(options.conversationId)}.json`,
      JSON.stringify(options.cursor),
    );
  }
  return Promise.resolve();
}

async function createBunMirrorDeps(env: Record<string, string | undefined>): Promise<AgyMirrorDeps> {
  const { HOME: home } = env;
  const agy = createTranslatorAgyState(home, "session");
  const configDir = claudeConfigDirOf(env);
  const sessionsDir = claudeSessionsDirOf(configDir);
  const sessionMap = createSessionMapStore(sessionsDir, { log: logWarning });
  const version = (await resolveInstalledClaudeVersion(env)) ?? DEFAULT_VERSION;
  return {
    version,
    uuid: () => crypto.randomUUID(),
    now: () => new Date().toISOString(),
    warn: logWarning,
    listConversations: async () => readAgyConversationSummaries(await agySummariesPath(home, realPathOf)),
    activeOwnedSessionIds: () => readActiveOwnedSessions(sessionsDir, sessionMap),
    targetSessionIds: () => readAgyToClaudeMap(sessionsDir),
    isWorkspaceDir: isExistingDirectory,
    listMcpServerNames: agy.listCatalogServers,
    readAgyTranscriptSize: async (conversationId: string) =>
      (await agy.statTranscript(conversationId))?.size ?? 0,
    readAgyTranscriptChunk: (conversationId: string, byteOffset: number) =>
      readTranscriptChunk(agy, { conversationId, byteOffset }),
    readMirrorCursor: (conversationId: string) => readCursorFile(sessionsDir, conversationId),
    writeMirrorCursor: (conversationId: string, cursor: AgyMirrorCursor) =>
      writeCursorFile(sessionsDir, { conversationId, cursor }),
    readClaudeTranscript: (cwd: string, sessionId: string, options?: { readonly tailBytes?: number }) =>
      readClaudeTranscriptFile(configDir, { cwd, sessionId, tailBytes: options?.tailBytes }),
    appendClaudeLines: (
      target: { readonly cwd: string; readonly sessionId: string },
      lines: readonly string[],
    ) => appendTranscriptLines({ configDir, cwd: target.cwd, sessionId: target.sessionId }, lines),
    writeSessionMap: (sessionId: string, mapping: AcpSessionMapping) => sessionMap.write(sessionId, mapping),
  };
}

function createWakeableSleep(intervalMs: number): { sleep(): Promise<void>; stop(): void } {
  let activeTimer: ReturnType<typeof setTimeout> | undefined;
  let activeWake: (() => void) | undefined;
  return {
    sleep: (): Promise<void> =>
      new Promise<void>((resolve) => {
        activeWake = resolve;
        activeTimer = setTimeout(() => {
          activeTimer = undefined;
          activeWake = undefined;
          resolve();
        }, intervalMs);
      }),
    stop: (): void => {
      if (activeTimer !== undefined) {
        clearTimeout(activeTimer);
        activeTimer = undefined;
      }
      activeWake?.();
      activeWake = undefined;
    },
  };
}

/** Runs `seatd-pipe --sync-agy [--watch]` to mirror `agy` sessions into the shared Claude transcript tree. */
async function runSyncAgy(argv: readonly string[]): Promise<void> {
  const isWatch = argv.includes("--watch");
  const deps = await createBunMirrorDeps(Bun.env);
  if (!isWatch) {
    const first = await syncAgySessionsOnce(deps);
    process.stdout.write(`${JSON.stringify(first)}\n`);
    return;
  }
  let isRunning = true;
  let hasPrintedInitial = false;
  const waiter = createWakeableSleep(WATCH_INTERVAL_MS);
  const stop = (): void => {
    isRunning = false;
    waiter.stop();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await runSequentialWatchLoop({
      shouldContinue: (): boolean => isRunning,
      runPass: async (): Promise<void> => {
        const stats = await syncAgySessionsOnce(deps);
        if (!hasPrintedInitial) {
          hasPrintedInitial = true;
          process.stdout.write(`${JSON.stringify(stats)}\n`);
        }
      },
      sleep: () => waiter.sleep(),
      onError: (error: unknown): void => logWarning(`sync pass failed: ${String(error)}`),
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

export { runSyncAgy };
