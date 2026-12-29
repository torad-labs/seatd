import type { AcpSessionMapping, JsonValue } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { mappingAfterWrite } from "./acp-pinned-servers.policy.ts";
import type {
  AgyChunkRead,
  AgyConversationSummary,
  AgyMirrorCursor,
  AgyMirrorDeps,
} from "./agy-mirror.types.ts";

/*
 * The `--sync-agy` mirror's edges held in memory for its tests: `agy`'s conversations and transcripts as given, and
 * what the mirror writes (cursors, Claude transcripts, session maps) kept in maps a test reads back. The Claude
 * transcripts are those in the folder of each conversation's workspace, by session id: a Desktop session whose
 * transcript is in another folder has none here. The session maps hold what a Desktop session's bridge left, when a
 * test gives it, and what the mirror writes, which keeps what the map knew of a conversation's servers as the real
 * store does.
 */

const NEWLINE_BYTE = 0x0a;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A step of `agy`'s transcript, as the line `agy` writes. */
function stepLine(entries: readonly (readonly [string, JsonValue | undefined])[]): string {
  return `${JSON.stringify(wireObject(entries))}\n`;
}

/** The step of a message the person sent. */
function userLine(text: string, createdAt = "2026-12-20T20:00:00Z"): string {
  return stepLine([
    ["source", "USER_EXPLICIT"],
    ["type", "USER_INPUT"],
    ["created_at", createdAt],
    ["content", `<USER_REQUEST>\n${text}\n</USER_REQUEST>`],
  ]);
}

function readSlicedTail(full: string | undefined, tailBytes: number | undefined): string | undefined {
  if (full === undefined || tailBytes === undefined) {
    return full;
  }
  const bytes = encoder.encode(full);
  if (bytes.byteLength <= tailBytes) {
    return full;
  }
  const slice = decoder.decode(bytes.subarray(bytes.byteLength - tailBytes));
  const nl = slice.indexOf("\n");
  if (nl === -1) {
    return slice;
  }
  return slice.slice(nl + 1);
}

/** `agy`'s transcripts at the edge: each one's size, and its complete lines from an offset, as the adapter reads them. */
function agyTranscriptReads(
  agyLogs: ReadonlyMap<string, string>,
): Pick<AgyMirrorDeps, "readAgyTranscriptSize" | "readAgyTranscriptChunk"> {
  return {
    readAgyTranscriptSize: (id: string) => Promise.resolve(encoder.encode(agyLogs.get(id) ?? "").byteLength),
    readAgyTranscriptChunk: (id: string, byteOffset: number): Promise<AgyChunkRead | undefined> => {
      const bytes = encoder.encode(agyLogs.get(id) ?? "").subarray(byteOffset);
      const nl = bytes.lastIndexOf(NEWLINE_BYTE);
      if (nl === -1) {
        return Promise.resolve(undefined);
      }
      return Promise.resolve({
        chunk: decoder.decode(bytes.subarray(0, nl)),
        nextByteOffset: byteOffset + nl + 1,
      });
    },
  };
}

/** What the mirror keeps beside each conversation, held in memory: cursors, Claude transcripts and session maps. */
interface MirrorStores {
  readonly claudeLogs: Map<string, string>;
  readonly cursors: Map<string, AgyMirrorCursor>;
  readonly sessionMaps: Map<string, AcpSessionMapping>;
  cursorWrites(): number;
}

type StoreMethods =
  | "readMirrorCursor"
  | "writeMirrorCursor"
  | "readClaudeTranscript"
  | "appendClaudeLines"
  | "readSessionMap"
  | "writeSessionMap";

function mirrorStoresOf(initial: {
  readonly claudeLogs?: ReadonlyMap<string, string>;
  readonly sessionMaps?: ReadonlyMap<string, AcpSessionMapping>;
}): MirrorStores & Pick<AgyMirrorDeps, StoreMethods> {
  const claudeLogs = new Map<string, string>(initial.claudeLogs ?? []);
  const cursors = new Map<string, AgyMirrorCursor>();
  const sessionMaps = new Map<string, AcpSessionMapping>(initial.sessionMaps ?? []);
  let writes = 0;
  return {
    claudeLogs,
    cursors,
    sessionMaps,
    cursorWrites: () => writes,
    readMirrorCursor: (id: string) => Promise.resolve(cursors.get(id)),
    writeMirrorCursor: (id: string, cursor: AgyMirrorCursor): Promise<void> => {
      writes += 1;
      cursors.set(id, cursor);
      return Promise.resolve();
    },
    readClaudeTranscript: (_cwd: string, id: string, options?: { readonly tailBytes?: number }) =>
      Promise.resolve(readSlicedTail(claudeLogs.get(id), options?.tailBytes)),
    appendClaudeLines: (
      target: { readonly cwd: string; readonly sessionId: string },
      lines: readonly string[],
    ): Promise<void> => {
      claudeLogs.set(target.sessionId, `${claudeLogs.get(target.sessionId) ?? ""}${lines.join("\n")}\n`);
      return Promise.resolve();
    },
    readSessionMap: (id: string) => Promise.resolve(sessionMaps.get(id)),
    writeSessionMap: (id: string, mapping: AcpSessionMapping): Promise<void> => {
      sessionMaps.set(id, mappingAfterWrite(sessionMaps.get(id), mapping));
      return Promise.resolve();
    },
  };
}

function createMirrorWorld(initial: {
  readonly conversations: AgyConversationSummary[];
  readonly agyLogs: Map<string, string>;
  readonly claudeLogs?: ReadonlyMap<string, string>;
  /** Each Desktop session's map as its bridge left it. */
  readonly sessionMaps?: ReadonlyMap<string, AcpSessionMapping>;
  readonly activeIds?: ReadonlySet<string>;
  readonly targetIds?: ReadonlyMap<string, string>;
}): MirrorStores & { readonly deps: AgyMirrorDeps; readonly warnings: string[] } {
  const { claudeLogs, cursors, sessionMaps, cursorWrites, ...storeMethods } = mirrorStoresOf(initial);
  const warnings: string[] = [];
  let seq = 0;
  const deps: AgyMirrorDeps = {
    version: "2.1.330",
    uuid: () => {
      seq += 1;
      return `m-${seq}`;
    },
    now: () => "2026-12-20T20:00:00Z",
    warn: (message: string): void => {
      warnings.push(message);
    },
    listConversations: () => Promise.resolve(initial.conversations),
    activeOwnedSessionIds: () => Promise.resolve(initial.activeIds ?? new Set<string>()),
    targetSessionIds: () => Promise.resolve(initial.targetIds ?? new Map<string, string>()),
    isWorkspaceDir: () => Promise.resolve(true),
    listMcpServerNames: () => Promise.resolve([]),
    ...agyTranscriptReads(initial.agyLogs),
    ...storeMethods,
  };
  return { deps, claudeLogs, cursors, sessionMaps, warnings, cursorWrites };
}

export { createMirrorWorld, stepLine, userLine };
