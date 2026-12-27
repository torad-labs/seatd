import { readdirSync } from "node:fs";
import {
  isRecordedStart,
  type ProcessStart,
  parseProcessStart,
  type StartForm,
} from "@seatd/host/process-start";
import { readBoundedJsonRecord } from "#adapters/host-files/bounded-record.ts";
import type { PeerLookup } from "./claude-peer-target.adapter.ts";
import { peerRouteOf } from "./peer-route.policy.ts";
import type { ObservedProcess, ProcessObserver } from "./process-observation.types.ts";
import { isStampedStart, isStreamJsonRecord } from "./process-reads.policy.ts";
import { isExpectedFsError } from "./transcript-files.ts";

/*
 * Joins one verified `seatd-pipe` bridge process (`--agy` or `--codex`) from `<recordsDir>/<pid>.json` so
 * peer messages can ride `pipeTurn` with verified peer-origin receipts. Requires a record whose route is the pipe
 * input (`peerRouteOf`): the bridge's own, whether or not it names the peer socket it serves for other senders, or
 * a socketless one a program drives over stream-json (Claude Desktop's or the SDK's), so booting or incompatible
 * plain terminal Claude processes never match, and Claude Code that serves its own socket is reached there. A record
 * binds its process by the start it records (`procStart`), in this daemon's pid space; a record that writes none
 * carries only the wall-clock ms the process stamped as it began (`startedAt`), which binds it within the window
 * `isStampedStart` keeps.
 */

const MAX_RECORD_BYTES = 32_768;
const RECORD_NAME = /^[1-9]\d*\.json$/u;

/** What binds a record to one life of its pid: the start it records, or the wall-clock ms it stamped. */
type RecordedStart =
  | { readonly kind: "procStart"; readonly procStart: string }
  | { readonly kind: "startedAt"; readonly startedAtMs: number };

interface PipeBridgeRecord {
  readonly pid: number;
  readonly sessionId: string;
  readonly start: RecordedStart;
}

interface PipeBridgeTarget {
  readonly pid: number;
  readonly procStart: string;
  readonly sessionId: string;
  isCurrent(): boolean;
}

/**
 * The start a record binds its process by: its `procStart` in this daemon's pid space, or, for a stream-json record
 * that writes none, its `startedAt`, in no other pid space it names.
 */
function recordedStartOf(
  row: Readonly<Record<string, unknown>>,
  pidDomain: string | undefined,
): RecordedStart | undefined {
  if (typeof row.procStart === "string" && row.procStart.length > 0) {
    if (pidDomain === undefined || row.pidDomain !== pidDomain) {
      return undefined;
    }
    return { kind: "procStart", procStart: row.procStart };
  }
  if (
    row.procStart === undefined &&
    isStreamJsonRecord(row) &&
    (row.pidDomain === undefined || row.pidDomain === pidDomain) &&
    typeof row.startedAt === "number" &&
    Number.isFinite(row.startedAt)
  ) {
    return { kind: "startedAt", startedAtMs: row.startedAt };
  }
  return undefined;
}

function pipeBridgeRecordOf(path: string, pidDomain: string | undefined): PipeBridgeRecord | undefined {
  const row = readBoundedJsonRecord(path, MAX_RECORD_BYTES, { isExpectedFsError });
  if (row === undefined || !path.endsWith(`/${row.pid}.json`) || peerRouteOf(row) !== "pipe") {
    return undefined;
  }
  const start = recordedStartOf(row, pidDomain);
  if (
    typeof row.pid !== "number" ||
    !Number.isSafeInteger(row.pid) ||
    row.pid <= 0 ||
    typeof row.sessionId !== "string" ||
    row.sessionId.length === 0 ||
    start === undefined
  ) {
    return undefined;
  }
  return { pid: row.pid, sessionId: row.sessionId, start };
}

function sameBridgeRecord(left: PipeBridgeRecord, right: PipeBridgeRecord | undefined): boolean {
  return (
    right !== undefined &&
    left.pid === right.pid &&
    left.sessionId === right.sessionId &&
    JSON.stringify(left.start) === JSON.stringify(right.start)
  );
}

function isRecordOfProcess(
  record: PipeBridgeRecord,
  seen: {
    readonly process: ObservedProcess;
    readonly lookup: PeerLookup;
    readonly observer: ProcessObserver;
  },
): boolean {
  const { process, lookup, observer } = seen;
  const start = parseProcessStart(process.identity);
  if (process.pid !== record.pid || start === undefined) {
    return false;
  }
  if (record.start.kind === "startedAt") {
    return isStampedStart(record.start.startedAtMs, {
      identity: process.identity,
      startAs: (identity: string, form: StartForm): string | undefined => observer.startAs(identity, form),
    });
  }
  return isRecordedStart(record.start.procStart, {
    start,
    forms: lookup.procStartForms,
    startAs: (written: ProcessStart, form: StartForm): string | undefined => observer.startAs(written, form),
  });
}

interface BridgeMatch {
  readonly path: string;
  readonly row: PipeBridgeRecord;
  readonly process: ObservedProcess;
}

function matchBridgeEntry(
  name: string,
  context: {
    readonly lookup: PeerLookup;
    readonly observer: ProcessObserver;
    readonly processes: readonly ObservedProcess[];
  },
): BridgeMatch | undefined {
  if (!RECORD_NAME.test(name)) {
    return undefined;
  }
  const path = `${context.lookup.recordsDir}/${name}`;
  const row = pipeBridgeRecordOf(path, context.lookup.pidDomain);
  if (row === undefined) {
    return undefined;
  }
  if (context.lookup.sessionId !== undefined && row.sessionId !== context.lookup.sessionId) {
    return undefined;
  }
  const matched = context.processes.find((process) =>
    isRecordOfProcess(row, { process, lookup: context.lookup, observer: context.observer }),
  );
  if (matched === undefined) {
    return undefined;
  }
  return { path, row, process: matched };
}

/** Joins the one verified process whose record's route is the pipe input: a `seatd-pipe` bridge, or a socketless one. */
function findPipeBridgePeer(lookup: PeerLookup, observer: ProcessObserver): PipeBridgeTarget | undefined {
  try {
    const observation = observer.observe(lookup.owner, { isFresh: true });
    if (observation.kind !== "known") {
      return undefined;
    }
    const matches = readdirSync(lookup.recordsDir)
      .map((name) => matchBridgeEntry(name, { lookup, observer, processes: observation.processes }))
      .filter((entry): entry is BridgeMatch => entry !== undefined);
    const [match] = matches;
    const verifiedStart = parseProcessStart(match?.process.identity ?? "");
    if (matches.length !== 1 || match === undefined || verifiedStart === undefined) {
      return undefined;
    }
    return {
      pid: match.row.pid,
      procStart: verifiedStart,
      sessionId: match.row.sessionId,
      isCurrent: (): boolean => {
        if (!sameBridgeRecord(match.row, pipeBridgeRecordOf(match.path, lookup.pidDomain))) {
          return false;
        }
        const current = findPipeBridgePeer(lookup, observer);
        return (
          current?.pid === match.row.pid &&
          current.procStart === verifiedStart &&
          current.sessionId === match.row.sessionId
        );
      },
    };
  } catch (error) {
    if (isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}

export type { PipeBridgeTarget };
export { findPipeBridgePeer };
