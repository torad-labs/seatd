import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import type { AcpSessionMapping, AcpSessionMapStore, TranscriptStore } from "./acp.types.ts";
import { claudeProjectFolderOf } from "./acp-args.policy.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { isJsonRecord, stringField } from "./acp-json.policy.ts";
import {
  mendTranscriptBeforeRead,
  type TranscriptMendPlaces,
  transcriptRepairRootsOf,
} from "./acp-transcript-repair.adapter.ts";

/*
 * Bun-native file adapters for `seatd-pipe --acp`: Claude-format JSONL transcripts under
 * `<config>/projects/<slug>/<sessionId>.jsonl`, `<config>/sessions/<pid>.json`, and warm `agy` session-id mappings
 * under `<config>/sessions/acp-map-<sessionId>.json`. Nothing here reads `agy`'s own files (`agy-state.adapter.ts`).
 */

const SAFE_ID_PATTERN = /[^a-zA-Z0-9._-]/gu;
const TRAILING_SLASHES = /\/+$/u;
const TRANSIENT_APPEND_CODES = new Set(["EINTR", "EBUSY", "EAGAIN"]);

function appendTextWithRetry(
  path: string,
  text: string,
  appendText: (filePath: string, content: string) => void,
): void {
  try {
    appendText(path, text);
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code !== undefined && TRANSIENT_APPEND_CODES.has(code)) {
      appendText(path, text);
      return;
    }
    throw error;
  }
}

function absoluteConfigDirOf(value: string | undefined, home: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  if (value === "~") {
    return home;
  }
  if (value.startsWith("~/")) {
    if (home !== undefined) {
      return `${home.replace(TRAILING_SLASHES, "")}/${value.slice(2)}`;
    }
    return undefined;
  }
  if (value.startsWith("/")) {
    return value;
  }
  return undefined;
}

function claudeConfigDirOf(env: Record<string, string | undefined>): string | undefined {
  let home: string | undefined;
  if (env.HOME?.startsWith("/") === true) {
    home = env.HOME;
  }
  if (env.CLAUDE_CONFIG_DIR !== undefined && env.CLAUDE_CONFIG_DIR.length > 0) {
    return absoluteConfigDirOf(env.CLAUDE_CONFIG_DIR, home);
  }
  if (home !== undefined) {
    return `${home.replace(TRAILING_SLASHES, "")}/.claude`;
  }
  return undefined;
}

function transcriptMendPlacesOf(
  env: Record<string, string | undefined>,
  agyState: AgyState,
): TranscriptMendPlaces {
  return {
    roots: transcriptRepairRootsOf(env, agyState),
    sessionsDir: claudeSessionsDirOf(claudeConfigDirOf(env)),
    log: (line: string): void => {
      process.stderr.write(`${line}\n`);
    },
  };
}

function createTranscriptStore(
  path: string | undefined,
  mend: TranscriptMendPlaces,
  storeOptions?: { appendText?(filePath: string, text: string): void },
): TranscriptStore {
  let writeChain: Promise<void> = Promise.resolve();
  let isMended = false;
  const appendText = storeOptions?.appendText ?? appendFileTextSync;
  return {
    readExisting: async (): Promise<string | undefined> => {
      if (path === undefined) {
        return undefined;
      }
      if (!isMended) {
        isMended = true;
        await mendTranscriptBeforeRead(path, mend);
      }
      const file = Bun.file(path);
      if (!(await file.exists())) {
        return undefined;
      }
      try {
        return await file.text();
      } catch (error: unknown) {
        if (errorCode(error) !== "ENOENT") {
          mend.log(`seatd-pipe: could not read transcript ${path}: ${describeError(error)}`);
        }
        return undefined;
      }
    },
    appendLine: (line: string, options?: { readonly isRequired?: boolean }): Promise<void> => {
      if (path === undefined) {
        if (options?.isRequired === true) {
          return Promise.reject(new Error("no transcript path for a required record"));
        }
        return Promise.resolve();
      }
      const previous = writeChain;
      const done = Promise.withResolvers<void>();
      writeChain = done.promise;
      return previous.then(() => {
        try {
          appendTextWithRetry(path, `${line}\n`, appendText);
        } catch (error: unknown) {
          mend.log(`seatd-pipe: could not append transcript line to ${path}: ${describeError(error)}`);
          throw error;
        } finally {
          done.resolve();
        }
      });
    },
  };
}

async function* linesOfBytes(source: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of source) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      yield buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer.length > 0) {
    yield buffer;
  }
}

function bytesOfReadable(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => {
      const reader = stream.getReader();
      return {
        next: async (): Promise<IteratorResult<Uint8Array>> => {
          const read = await reader.read();
          if (read.done) {
            return { value: undefined, done: true };
          }
          return { value: read.value, done: false };
        },
      };
    },
  };
}

function claudeSessionsDirOf(configDir: string | undefined): string | undefined {
  if (configDir !== undefined && configDir.length > 0) {
    return `${configDir}/sessions`;
  }
  return undefined;
}

function claudeSessionRecordPathOf(sessionsDir: string | undefined, pid: number): string | undefined {
  if (sessionsDir !== undefined && sessionsDir.length > 0) {
    return `${sessionsDir}/${pid}.json`;
  }
  return undefined;
}

function claudeTranscriptPathOf(
  configDir: string | undefined,
  options: { readonly projectSlug: string; readonly sessionId: string },
): string | undefined {
  if (configDir !== undefined && configDir.length > 0) {
    const safeId = options.sessionId.replace(SAFE_ID_PATTERN, "_");
    return `${configDir}/projects/${options.projectSlug}/${safeId}.jsonl`;
  }
  return undefined;
}

function mapFilePathOf(sessionsDir: string, sessionId: string, filePrefix: string): string {
  const safeId = sessionId.replace(SAFE_ID_PATTERN, "_");
  return `${sessionsDir}/${filePrefix}${safeId}.json`;
}

function parseSessionMapping(text: string): AcpSessionMapping | undefined {
  const parsed: unknown = JSON.parse(text);
  if (!isJsonRecord(parsed)) {
    return undefined;
  }
  const agySessionId = stringField(parsed, "agySessionId");
  if (agySessionId === undefined || agySessionId.length === 0) {
    return undefined;
  }
  return { agySessionId, lastSyncedUuid: stringField(parsed, "lastSyncedUuid") ?? null };
}

function createSessionMapStore(
  sessionsDir: string | undefined,
  options?: { readonly filePrefix?: string; log?(line: string): void },
): AcpSessionMapStore {
  const filePrefix = options?.filePrefix ?? "acp-map-";
  const writeChains = new Map<string, Promise<void>>();
  return {
    read: async (sessionId: string): Promise<AcpSessionMapping | undefined> => {
      if (sessionsDir === undefined || sessionId.length === 0) {
        return undefined;
      }
      const file = Bun.file(mapFilePathOf(sessionsDir, sessionId, filePrefix));
      if (!(await file.exists())) {
        return undefined;
      }
      try {
        return parseSessionMapping(await file.text());
      } catch (error: unknown) {
        if (errorCode(error) !== "ENOENT") {
          options?.log?.(`seatd-pipe: could not read session map for ${sessionId}: ${describeError(error)}`);
        }
        return undefined;
      }
    },
    write: (sessionId: string, mapping: AcpSessionMapping): Promise<void> => {
      if (sessionsDir === undefined || sessionId.length === 0) {
        return Promise.resolve();
      }
      const previous = writeChains.get(sessionId) ?? Promise.resolve();
      const done = Promise.withResolvers<void>();
      writeChains.set(sessionId, done.promise);
      return previous.then(() => {
        try {
          replacePrivateFileSync(mapFilePathOf(sessionsDir, sessionId, filePrefix), JSON.stringify(mapping));
        } catch (error: unknown) {
          // Desktop's turns go on, but a later resume of this id cannot find agy's conversation: say so.
          options?.log?.(
            `seatd-pipe: could not save the session map for ${sessionId}; a resume will hand over text (${describeError(error)})`,
          );
        } finally {
          if (writeChains.get(sessionId) === done.promise) {
            writeChains.delete(sessionId);
          }
          done.resolve();
        }
      });
    },
  };
}

function translatorFilesOf(
  cwd: string,
  options: { readonly env: Record<string, string | undefined>; readonly agyState: AgyState },
): {
  readonly configDir: string | undefined;
  readonly sessionsDir: string | undefined;
  transcriptPathOf(sessionId: string): string | undefined;
  openTranscript(sessionId: string): TranscriptStore;
} {
  const { env, agyState } = options;
  const configDir = claudeConfigDirOf(env);
  const sessionsDir = claudeSessionsDirOf(configDir);
  const projectSlug = claudeProjectFolderOf(cwd);
  const mend = transcriptMendPlacesOf(env, agyState);
  const transcriptPathOf = (sessionId: string): string | undefined =>
    claudeTranscriptPathOf(configDir, { projectSlug, sessionId });
  return {
    configDir,
    sessionsDir,
    transcriptPathOf,
    openTranscript: (sessionId: string): TranscriptStore =>
      createTranscriptStore(transcriptPathOf(sessionId), mend),
  };
}

export {
  bytesOfReadable,
  claudeConfigDirOf,
  claudeSessionRecordPathOf,
  claudeSessionsDirOf,
  claudeTranscriptPathOf,
  createSessionMapStore,
  createTranscriptStore,
  linesOfBytes,
  translatorFilesOf,
};
