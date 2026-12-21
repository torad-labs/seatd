import {
  type AgyState,
  agySummariesPath,
  type TranscriptWatch,
} from "../adapters/agy-state/agy-state.adapter.ts";
import { readAgyConversationSummaries } from "../adapters/agy-state/agy-summaries.sqlite.ts";
import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import { type FileWatchHandle, watchDirectoryFile } from "../adapters/host-files/file-watch.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import type { AcpSessionMapping } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { claudeProjectFolderOf, DEFAULT_VERSION } from "./acp-args.policy.ts";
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
import { createMirrorWatch, type MirrorWatchEdges, type WatchCallbacks } from "./agy-mirror-watch.service.ts";
import { isMirroredWorkspace } from "./agy-mirror-workspace.adapter.ts";

/*
 * Bun-native adapter for `seatd-pipe --sync-agy [--watch]`: reads root conversations from
 * `~/.gemini/antigravity-cli/conversation_summaries.db`, streams incremental chunks from
 * `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`, and appends them via
 * O_APPEND into the shared `~/.claude/projects/<slug>/<id>.jsonl` + `acp-map-<id>.json` tree.
 */

const SAFE_ID_PATTERN = /[^a-zA-Z0-9._-]/gu;
const CURSOR_PREFIX = "agy-mirror-";
const NEWLINE_BYTE = 0x0a;
const decoder = new TextDecoder();

function safeIdOf(id: string): string {
  return id.replace(SAFE_ID_PATTERN, "_");
}

function logWarning(message: string): void {
  process.stderr.write(`[seatd-pipe --sync-agy] ${message}\n`);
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
    isWorkspaceDir: (cwd: string) => isMirroredWorkspace(cwd, logWarning),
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

/** A sleep a change cuts short; a change while no sleep runs cuts the next one short. */
function createWaker(): { sleep(ms: number): Promise<void>; wake(): void; stop(): void } {
  let woken: (() => void) | undefined;
  let isOwed = false;
  let isStopped = false;
  return {
    sleep: (ms: number): Promise<void> => {
      if (isOwed || isStopped) {
        isOwed = false;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          woken = undefined;
          resolve();
        }, ms);
        woken = (): void => {
          clearTimeout(timer);
          woken = undefined;
          resolve();
        };
      });
    },
    wake: (): void => {
      if (woken === undefined) {
        isOwed = true;
      } else {
        woken();
      }
    },
    stop: (): void => {
      isStopped = true;
      woken?.();
    },
  };
}

/** `agy`'s summaries database and each conversation's transcript, watched where the host can. */
async function mirrorWatchEdges(home: string | undefined, agy: AgyState): Promise<MirrorWatchEdges> {
  const dbPath = await agySummariesPath(home, realPathOf);
  const slash = dbPath?.lastIndexOf("/") ?? -1;
  return {
    watchSummaries: (callbacks: WatchCallbacks): FileWatchHandle | undefined => {
      if (dbPath === undefined || slash < 0) {
        return;
      }
      const dirPath = dbPath.slice(0, slash);
      const handles = [dbPath.slice(slash + 1), `${dbPath.slice(slash + 1)}-wal`].map((fileName: string) =>
        watchDirectoryFile({ dirPath, fileName, ...callbacks }),
      );
      const close = (): void => {
        for (const fileWatch of handles) {
          fileWatch?.close();
        }
      };
      if (handles.includes(undefined)) {
        close();
        return;
      }
      return { close };
    },
    watchTranscript: (
      conversationId: string,
      callbacks: WatchCallbacks,
    ): Promise<TranscriptWatch | undefined> => agy.watchTranscript(conversationId, callbacks),
    now: (): number => performance.now(),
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
  const agy = createTranslatorAgyState(Bun.env.HOME, "session");
  const waker = createWaker();
  const watch = createMirrorWatch(deps, await mirrorWatchEdges(Bun.env.HOME, agy), waker.wake);
  let isRunning = true;
  let hasPrintedInitial = false;
  const stop = (): void => {
    isRunning = false;
    waker.stop();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await runSequentialWatchLoop({
      shouldContinue: (): boolean => isRunning,
      runPass: async (): Promise<void> => {
        const stats = await watch.runPass();
        if (!hasPrintedInitial && stats !== undefined) {
          hasPrintedInitial = true;
          process.stdout.write(`${JSON.stringify(stats)}\n`);
        }
      },
      sleep: () => waker.sleep(watch.sleepMs()),
      onError: (error: unknown): void => logWarning(`sync pass failed: ${String(error)}`),
    });
  } finally {
    watch.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

export { runSyncAgy };
