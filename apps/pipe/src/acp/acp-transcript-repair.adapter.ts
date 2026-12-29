import { chooseRoot } from "@seatd/protocol/root-folder";
import { codeOf, messageOf } from "@seatd/protocol/thrown-error";
import type { TranscriptSlice } from "../adapters/agy-state/agy-file.adapter.ts";
import type { TranscriptSource } from "../adapters/agy-state/agy-state.adapter.ts";
import {
  replaceFileIfSizeIsSync,
  replacePrivateFileSync,
  writePrivateFileSync,
} from "../adapters/host-files/replace-file.adapter.ts";
import type { JsonRecord } from "./acp.types.ts";
import { safeIdOf } from "./acp-args.policy.ts";
import type { CheckpointStep, Compaction } from "./acp-compaction.types.ts";
import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";
import { fullStepContentOf } from "./acp-transcript-full.policy.ts";
import {
  repairTranscriptLines,
  syncedUuidAfterMend,
  type TranscriptRepair,
} from "./acp-transcript-repair.policy.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * Mends a Claude transcript an earlier bridge left damaged, when a bridge opens it again (see
 * `acp-transcript-repair.policy.ts`). It reads `agy`'s last compaction of the conversation from the end of `agy`'s
 * logs, keeps a private copy of the transcript under seatd's state folder (a `.jsonl` beside it would show up in
 * Claude as a session of its own), and replaces the transcript by rename only while it is still the size it was
 * read at. A transcript that needs nothing is not written. It never fails an open: whatever goes wrong leaves the
 * file as it was and comes back as the one line the bridge logs. The transcript store runs it before its first read,
 * so both bridges mend a transcript they open, whichever model wrote it last.
 */

const FIRST_TAIL_BYTES = 1_048_576;
const JSONL_SUFFIX = /\.jsonl$/u;

interface TranscriptRepairRoots {
  readonly agyState: Pick<TranscriptSource, "readTranscript"> & {
    readonly whole: Pick<TranscriptSource, "readTranscript">;
  };
  /** Where copies of mended transcripts are kept, outside Claude's projects folder. */
  readonly backupRoot: string | undefined;
}

interface TranscriptMendPlaces {
  readonly roots: TranscriptRepairRoots;
  /** `<config>/sessions`, where the `agy` bridge maps a Claude session to its `agy` conversation. */
  readonly sessionsDir: string | undefined;
  log(line: string): void;
}

interface TranscriptRepairRequest {
  readonly transcriptPath: string;
  /** The `agy` conversation the transcript was written from, when there is one. */
  readonly agySessionId: string | undefined;
  readonly roots: TranscriptRepairRoots;
  readonly now: number;
  uuid(): string;
  /** Told once the mended transcript has replaced the original, with the summary's id when a compaction went in. */
  onMended?(repair: TranscriptRepair, summaryUuid: string): void;
}

/** seatd's state folder and `agy`'s brain, by the environment the bridge runs in. */
function transcriptRepairRootsOf(
  env: Record<string, string | undefined>,
  agyState: TranscriptRepairRoots["agyState"],
): TranscriptRepairRoots {
  const root = chooseRoot(env);
  if (!root.ok) {
    return { agyState, backupRoot: undefined };
  }
  const choice = root.value;
  if (choice.kind === "named") {
    return { agyState, backupRoot: `${choice.root}/transcript-backups` };
  }
  return { agyState, backupRoot: `${choice.standardRoot}/transcript-backups` };
}

/** The last line of the file's tail that holds `marker` and passes `accept`, reading back further until found. */
async function lastLineWith(
  read: (length: number) => Promise<TranscriptSlice | undefined>,
  options: { readonly marker: string; readonly span: number; accept(line: string): boolean },
): Promise<string | undefined> {
  const slice = await read(options.span);
  if (slice === undefined) {
    return undefined;
  }
  const lines = new TextDecoder().decode(slice.bytes).split("\n");
  if (slice.from > 0) {
    lines.shift();
  }
  const found = lines.findLast((line) => line.includes(options.marker) && options.accept(line));
  if (found !== undefined || slice.from === 0) {
    return found;
  }
  return await lastLineWith(read, { ...options, span: options.span * 2 });
}

function checkpointOf(line: string): CheckpointStep | undefined {
  return parseWakeupStepsFromChunk(line).find((step): step is CheckpointStep => step.kind === "checkpoint");
}

/** `agy`'s last compaction of the conversation, with its whole summary. */
async function lastCompactionOf(
  agyState: TranscriptRepairRoots["agyState"],
  id: string,
): Promise<Compaction | undefined> {
  const accept = (text: string): boolean => checkpointOf(text) !== undefined;
  const line = await lastLineWith((tail) => agyState.readTranscript(id, { tail }), {
    marker: '"CHECKPOINT"',
    span: FIRST_TAIL_BYTES,
    accept,
  });
  const checkpoint = checkpointOf(line ?? "");
  if (checkpoint === undefined) {
    return undefined;
  }
  let { summary } = checkpoint;
  const { stepIndex } = checkpoint;
  if (checkpoint.isTruncated && stepIndex !== undefined) {
    const summaryIn = (text: string): string | undefined =>
      fullStepContentOf(text, { kind: "CHECKPOINT", stepIndex });
    const fullLine = await lastLineWith((tail) => agyState.whole.readTranscript(id, { tail }), {
      marker: "CHECKPOINT",
      span: FIRST_TAIL_BYTES,
      accept: (text: string): boolean => summaryIn(text) !== undefined,
    });
    summary = summaryIn(fullLine ?? "") ?? summary;
  }
  return { summary, preTokens: checkpoint.preTokens, createdAtMs: checkpoint.createdAtMs };
}

/** The session a transcript belongs to, by its file's name. */
function nameOf(transcriptPath: string): string {
  return transcriptPath.slice(transcriptPath.lastIndexOf("/") + 1).replace(JSONL_SUFFIX, "");
}

function whatChanged(repair: TranscriptRepair): string {
  const parts: string[] = [];
  if (repair.boundaryLine !== undefined) {
    parts.push(
      `ended where agy compacted, at line ${repair.boundaryLine}, ${repair.reparented} lines re-chained`,
    );
  }
  if (repair.filledResults > 0) {
    parts.push(`${repair.filledResults} empty failed tool results filled`);
  }
  return parts.join("; ");
}

async function repairOrThrow(request: TranscriptRepairRequest): Promise<string | undefined> {
  const { transcriptPath, roots } = request;
  const file = Bun.file(transcriptPath);
  if (!(await file.exists())) {
    return undefined;
  }
  const bytes = await file.bytes();
  const lines = new TextDecoder().decode(bytes).split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const name = nameOf(transcriptPath);
  let compaction: Compaction | undefined;
  if (request.agySessionId !== undefined) {
    compaction = await lastCompactionOf(roots.agyState, request.agySessionId);
  }
  const boundaryUuid = request.uuid();
  const summaryUuid = request.uuid();
  const repair = repairTranscriptLines({
    lines,
    compaction,
    fallbackSessionId: name,
    boundaryUuid,
    summaryUuid,
  });
  if (!repair.isChanged) {
    return undefined;
  }
  if (roots.backupRoot === undefined) {
    return `transcript ${name}: needs mending (${whatChanged(repair)}), left as it was: no state folder for its copy`;
  }
  const project = transcriptPath.split("/").at(-2) ?? "";
  const backup = `${roots.backupRoot}/${project}/${name}-${request.now}-${crypto.randomUUID()}.jsonl`;
  writePrivateFileSync(backup, bytes);
  if (!replaceFileIfSizeIsSync(transcriptPath, `${repair.lines.join("\n")}\n`, bytes.byteLength)) {
    return `transcript ${name}: grew while it was mended, left as it was; mended next time it opens`;
  }
  request.onMended?.(repair, summaryUuid);
  return `transcript ${name}: mended (${whatChanged(repair)}); the original is at ${backup}`;
}

interface SessionMapFile {
  readonly path: string;
  readonly record: JsonRecord;
}

/** The `agy` bridge's map of the session to its `agy` conversation, when there is one that can be read. */
async function sessionMapOf(
  sessionsDir: string | undefined,
  sessionId: string,
  log: (line: string) => void,
): Promise<SessionMapFile | undefined> {
  if (sessionsDir === undefined) {
    return undefined;
  }
  const path = `${sessionsDir}/acp-map-${safeIdOf(sessionId)}.json`;
  try {
    const record = parseJsonRecordLine(await Bun.file(path).text());
    if (record === undefined) {
      return undefined;
    }
    return { path, record };
  } catch (error: unknown) {
    // No map, or one that cannot be read: it names no other conversation.
    if (codeOf(error) !== "ENOENT") {
      log(`seatd-pipe: could not read session map ${path} before transcript repair: ${messageOf(error)}`);
    }
    return undefined;
  }
}

/**
 * `agy` is never handed its own compaction as another model's turns: once one goes in after the last line `agy` was
 * handed, the map says `agy` stands at its summary (`syncedUuidAfterMend`).
 */
function moveSyncedPastCompaction(
  map: SessionMapFile,
  mended: { readonly repair: TranscriptRepair; readonly summaryUuid: string; log(line: string): void },
): void {
  const lastSyncedUuid = stringField(map.record, "lastSyncedUuid") ?? null;
  const synced = syncedUuidAfterMend(mended.repair, { summaryUuid: mended.summaryUuid, lastSyncedUuid });
  if (synced === undefined) {
    return;
  }
  try {
    replacePrivateFileSync(map.path, JSON.stringify({ ...map.record, lastSyncedUuid: synced }));
  } catch (error) {
    mended.log(
      `transcript mended, but agy's place in it could not be moved past its compaction: ${String(error)}`,
    );
  }
}

/**
 * Mends the transcript at `transcriptPath` before a bridge first reads it, from the `agy` conversation the session
 * map names, else the session's own id, which is the conversation's when the `agy` bridge started it (a Codex thread
 * has neither, so only its results mend), and logs what it did. Never throws.
 */
async function mendTranscriptBeforeRead(transcriptPath: string, places: TranscriptMendPlaces): Promise<void> {
  const sessionId = nameOf(transcriptPath);
  const map = await sessionMapOf(places.sessionsDir, sessionId, places.log);
  const said = await repairTranscriptFile({
    transcriptPath,
    agySessionId: stringField(map?.record, "agySessionId") ?? sessionId,
    roots: places.roots,
    now: Date.now(),
    uuid: (): string => crypto.randomUUID(),
    onMended: (repair: TranscriptRepair, summaryUuid: string): void => {
      if (map !== undefined) {
        moveSyncedPastCompaction(map, { repair, summaryUuid, log: places.log });
      }
    },
  });
  if (said !== undefined) {
    places.log(said);
  }
}

/** Mends the transcript when it needs it; the line to log when anything was done or went wrong. */
async function repairTranscriptFile(request: TranscriptRepairRequest): Promise<string | undefined> {
  try {
    return await repairOrThrow(request);
  } catch (error) {
    return `transcript repair skipped, the file is as it was: ${String(error)}`;
  }
}

export type { TranscriptMendPlaces, TranscriptRepairRoots };
export { mendTranscriptBeforeRead, repairTranscriptFile, transcriptRepairRootsOf };
