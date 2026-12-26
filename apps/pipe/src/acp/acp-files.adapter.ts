import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { moveSessionFilesSync } from "../adapters/host-files/session-files-move.adapter.ts";
import type { AcpSessionMapping, AcpSessionMapStore, TranscriptStore } from "./acp.types.ts";
import { claudeProjectFolderOf } from "./acp-args.policy.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { mappingAfterWrite, sessionMappingOf } from "./acp-pinned-servers.policy.ts";
import { type TranscriptMendPlaces, transcriptRepairRootsOf } from "./acp-transcript-repair.adapter.ts";
import { createTranscriptStore } from "./acp-transcript-store.adapter.ts";

/*
 * Bun-native file adapters for `seatd-pipe --agy`: Claude-format JSONL transcripts under
 * `<config>/projects/<slug>/<sessionId>.jsonl`, `<config>/sessions/<pid>.json`, and warm `agy` session-id mappings
 * under `<config>/sessions/acp-map-<sessionId>.json`. Nothing here reads `agy`'s own files (`agy-state.adapter.ts`).
 */

const SAFE_ID_PATTERN = /[^a-zA-Z0-9._-]/gu;
const TRAILING_SLASHES = /\/+$/u;
const TRANSCRIPT_SUFFIX = ".jsonl";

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
    return `${configDir}/projects/${options.projectSlug}/${safeId}${TRANSCRIPT_SUFFIX}`;
  }
  return undefined;
}

function mapFilePathOf(sessionsDir: string, sessionId: string, filePrefix: string): string {
  const safeId = sessionId.replace(SAFE_ID_PATTERN, "_");
  return `${sessionsDir}/${filePrefix}${safeId}.json`;
}

function createSessionMapStore(
  sessionsDir: string | undefined,
  options?: { readonly filePrefix?: string; log?(line: string): void },
): AcpSessionMapStore {
  const filePrefix = options?.filePrefix ?? "acp-map-";
  const writeChains = new Map<string, Promise<void>>();
  const read = async (sessionId: string): Promise<AcpSessionMapping | undefined> => {
    if (sessionsDir === undefined || sessionId.length === 0) {
      return undefined;
    }
    const file = Bun.file(mapFilePathOf(sessionsDir, sessionId, filePrefix));
    if (!(await file.exists())) {
      return undefined;
    }
    try {
      return sessionMappingOf(JSON.parse(await file.text()));
    } catch (error: unknown) {
      if (errorCode(error) !== "ENOENT") {
        options?.log?.(`seatd-pipe: could not read session map for ${sessionId}: ${describeError(error)}`);
      }
      return undefined;
    }
  };
  return {
    read,
    write: (sessionId: string, mapping: AcpSessionMapping): Promise<void> => {
      if (sessionsDir === undefined || sessionId.length === 0) {
        return Promise.resolve();
      }
      const previous = writeChains.get(sessionId) ?? Promise.resolve();
      const done = Promise.withResolvers<void>();
      writeChains.set(sessionId, done.promise);
      return previous.then(async () => {
        try {
          const kept = mappingAfterWrite(await read(sessionId), mapping);
          replacePrivateFileSync(mapFilePathOf(sessionsDir, sessionId, filePrefix), JSON.stringify(kept));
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
  launchFolder: string,
  options: { readonly env: Record<string, string | undefined>; readonly agyState: AgyState },
): {
  readonly configDir: string | undefined;
  readonly sessionsDir: string | undefined;
  /** The folder the session works in, whose project these files are of. */
  readonly cwd: string;
  transcriptPathOf(sessionId: string): string | undefined;
  openTranscript(sessionId: string): TranscriptStore;
  /** As `WorkFolders.moveSession`. */
  moveSession(sessionId: string, folder: string): void;
} {
  const { env, agyState } = options;
  const configDir = claudeConfigDirOf(env);
  const sessionsDir = claudeSessionsDirOf(configDir);
  let cwd = launchFolder;
  const mend = transcriptMendPlacesOf(env, agyState);
  const transcriptPathOf = (sessionId: string): string | undefined =>
    claudeTranscriptPathOf(configDir, { projectSlug: claudeProjectFolderOf(cwd), sessionId });
  return {
    configDir,
    sessionsDir,
    get cwd(): string {
      return cwd;
    },
    transcriptPathOf,
    openTranscript: (sessionId: string): TranscriptStore =>
      createTranscriptStore(() => transcriptPathOf(sessionId), mend),
    moveSession: (sessionId: string, folder: string): void => {
      const projectSlug = claudeProjectFolderOf(folder);
      const from = transcriptPathOf(sessionId);
      const to = claudeTranscriptPathOf(configDir, { projectSlug, sessionId });
      if (from !== undefined && to !== undefined && from !== to) {
        // Beside the transcript lies a folder of its name, with those of its subagents.
        moveSessionFilesSync(`${configDir}/projects/${projectSlug}`, [
          { from, to },
          { from: from.slice(0, -TRANSCRIPT_SUFFIX.length), to: to.slice(0, -TRANSCRIPT_SUFFIX.length) },
        ]);
      }
      cwd = folder;
    },
  };
}

export {
  bytesOfReadable,
  claudeConfigDirOf,
  claudeSessionRecordPathOf,
  claudeSessionsDirOf,
  claudeTranscriptPathOf,
  createSessionMapStore,
  linesOfBytes,
  translatorFilesOf,
};
