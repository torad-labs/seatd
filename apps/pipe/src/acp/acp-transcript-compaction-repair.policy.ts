import type { JsonRecord } from "./acp.types.ts";
import { compactionLinesOf } from "./acp-compaction.policy.ts";
import type { Compaction } from "./acp-compaction.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import type { TranscriptOwner } from "./acp-transcript.policy.ts";

/*
 * A Claude transcript written by a bridge from before it compacted with `agy` runs on past `agy`'s last compaction,
 * until no model can resume it. This ends it where `agy` compacted, as the bridge now does live: the standard
 * boundary and `agy`'s summary go in at the first turn written after `agy` began compacting, moved past any result
 * of a call made before it, and every later line chained to a line before the boundary is chained to the summary.
 * Nothing is removed. It is the hand repair of November 24, 2026 (`transcript-repair-compaction.ts`) as a policy.
 */

type Line = JsonRecord | undefined;

const SECOND_MS = 1000;

interface CompactionRepairInput {
  readonly lines: readonly string[];
  readonly records: readonly Line[];
  readonly compaction: Compaction;
  readonly fallbackSessionId: string;
  readonly boundaryUuid: string;
  readonly summaryUuid: string;
}

interface CompactionRepair {
  readonly lines: readonly string[];
  /** The boundary's line in the repaired transcript, counted from 1. */
  readonly boundaryLine: number;
  readonly reparented: number;
}

function blocksOf(line: Line): readonly JsonRecord[] {
  return arrayField(recordField(line, "message"), "content").filter(isJsonRecord);
}

function isTurn(line: Line): boolean {
  const type = stringField(line, "type");
  return type === "user" || type === "assistant";
}

function isBoundary(line: Line): boolean {
  return stringField(line, "type") === "system" && stringField(line, "subtype") === "compact_boundary";
}

/** Where the transcript's live segment starts, after its last boundary, and that boundary's time. */
function lastBoundaryOf(records: readonly Line[]): { readonly start: number; readonly atMs: number } {
  let start = 0;
  let atMs = 0;
  records.forEach((line, index) => {
    if (isBoundary(line)) {
      start = index + 1;
      atMs = Date.parse(String(line?.timestamp ?? ""));
    }
  });
  return { start, atMs };
}

function firstTurnAfter(records: readonly Line[], start: number, checkpointMs: number): number {
  for (let index = start; index < records.length; index += 1) {
    const atMs = Date.parse(String(records[index]?.timestamp ?? ""));
    if (isTurn(records[index]) && Number.isFinite(atMs) && atMs >= checkpointMs + SECOND_MS) {
      return index;
    }
  }
  return records.length;
}

function callsOpenAt(records: readonly Line[], start: number, at: number): Set<string> {
  const open = new Set<string>();
  for (let index = start; index < at; index += 1) {
    for (const block of blocksOf(records[index])) {
      if (block.type === "tool_use") {
        open.add(String(block.id));
      }
      if (block.type === "tool_result") {
        open.delete(String(block.tool_use_id));
      }
    }
  }
  return open;
}

function lastResultOfAny(records: readonly Line[], at: number, open: ReadonlySet<string>): number {
  for (let index = records.length - 1; index >= at; index -= 1) {
    const answers = blocksOf(records[index]).some(
      (block) => block.type === "tool_result" && open.has(String(block.tool_use_id)),
    );
    if (answers) {
      return index;
    }
  }
  return -1;
}

/** The boundary moves past the last result of any call made before it, so no result is left without its call. */
function boundaryIndexOf(records: readonly Line[], start: number, checkpointMs: number): number {
  let at = firstTurnAfter(records, start, checkpointMs);
  let answered = lastResultOfAny(records, at, callsOpenAt(records, start, at));
  while (answered !== -1) {
    at = answered + 1;
    answered = lastResultOfAny(records, at, callsOpenAt(records, start, at));
  }
  return at;
}

function hasOwner(line: Line): boolean {
  return typeof line?.cwd === "string" && typeof line.sessionId === "string";
}

function ownerOf(line: Line, fallbackSessionId: string): TranscriptOwner {
  return {
    sessionId: stringField(line, "sessionId") ?? fallbackSessionId,
    cwd: stringField(line, "cwd") ?? "",
    version: stringField(line, "version") ?? "",
    entrypoint: stringField(line, "entrypoint") ?? "",
  };
}

interface Head {
  readonly uuids: ReadonlySet<string>;
  readonly previousUuid: string | null;
  readonly owner: Line;
}

/** What comes before the boundary: its lines' ids, its last turn, and the session the boundary is written for. */
function headOf(records: readonly Line[], at: number): Head {
  const uuids = new Set<string>();
  let previousUuid: string | null = null;
  let owner: Line;
  for (let index = 0; index < at; index += 1) {
    const line = records[index];
    const uuid = stringField(line, "uuid");
    if (uuid !== undefined) {
      uuids.add(uuid);
      if (isTurn(line)) {
        previousUuid = uuid;
      }
    }
    if (hasOwner(line)) {
      owner = line;
    }
  }
  return { uuids, previousUuid, owner: owner ?? records.find(hasOwner) };
}

/** The repair, or undefined when the transcript already ends at or after `agy`'s compaction. */
function compactionRepairOf(input: CompactionRepairInput): CompactionRepair | undefined {
  const { records, compaction } = input;
  const checkpointMs = compaction.createdAtMs;
  const last = lastBoundaryOf(records);
  if (checkpointMs === undefined || checkpointMs <= last.atMs) {
    return undefined;
  }
  const at = boundaryIndexOf(records, last.start, checkpointMs);
  const head = headOf(records, at);
  const compactionLines = compactionLinesOf({
    owner: ownerOf(head.owner, input.fallbackSessionId),
    previousUuid: head.previousUuid,
    boundaryUuid: input.boundaryUuid,
    summaryUuid: input.summaryUuid,
    timestamp: new Date(checkpointMs).toISOString(),
    summary: compaction.summary,
    preTokens: compaction.preTokens,
  });
  let reparented = 0;
  const tail = input.lines.slice(at).map((text, offset) => {
    const line = records[at + offset];
    const parentUuid = stringField(line, "parentUuid");
    if (line === undefined || parentUuid === undefined || !head.uuids.has(parentUuid)) {
      return text;
    }
    reparented += 1;
    return JSON.stringify({ ...line, parentUuid: input.summaryUuid });
  });
  return {
    lines: [...input.lines.slice(0, at), ...compactionLines, ...tail],
    boundaryLine: at + 1,
    reparented,
  };
}

export type { CompactionRepair, CompactionRepairInput };
export { compactionRepairOf, isBoundary };
