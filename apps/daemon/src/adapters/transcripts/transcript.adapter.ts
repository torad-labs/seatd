/**
 * Reads the transcript files the seats' harnesses write, in the format and folders each one's profile
 * names, for messaging's confirmation and status's last reply (docs/cli-reference.md §4.4, §5,
 * docs/harness-profiles.md section 4). Reads stream in 1 MiB chunks, cache matched line offsets, and tail
 * assistant replies so no transcript read blocks the daemon's main loop.
 */

import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import type { TranscriptPort, TranscriptSource } from "#features/messaging/transcript.port.ts";
import type { SessionTarget } from "#features/sessions/session-identity.port.ts";
import type { ActivityRecord, ActivityRecordRules } from "#kernel/activity-record.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { harnessProcessOf } from "./harness-record.adapter.ts";
import { createRolloutState, processOf } from "./seat-rollout.adapter.ts";
import { bindInspectedSession } from "./session-binding.adapter.ts";
import { inspectSession, inspectSessionTarget } from "./session-inspection.adapter.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";
import { readActivityRecord } from "./transcript-activity.adapter.ts";
import { byteSize, NotRegularFileError } from "./transcript-bytes.adapter.ts";
import { createTurnCounter } from "./transcript-counter.adapter.ts";
import { isExpectedFsError } from "./transcript-files.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";
import type { RolloutState, TranscriptAdapterDeps } from "./transcript-seats.types.ts";
import {
  locateSource,
  lookupOf,
  runningSessionOf,
  type SeatLookup,
  sessionQueryOf,
} from "./transcript-sources.adapter.ts";
import { readLatestAssistant } from "./transcript-tail.adapter.ts";

// Only a provider known to keep no transcript the daemon reads keeps nothing to read. A seat with no
// declaration yet, or one whose declaration cannot be read, has an unknown provider, which the row
// waits out.
function keepsTranscript(deps: TranscriptAdapterDeps, seat: SeatName): boolean {
  try {
    const declaration = deps.getDeclaration(seat);
    return declaration === undefined || deps.layoutOf(declaration.provider) !== undefined;
  } catch (error) {
    deps.logger?.warn("reading declaration for transcript availability failed", { seat, error });
    return true;
  }
}

function readLatestReply(path: string): string | undefined {
  try {
    return readLatestAssistant(path);
  } catch (error) {
    if (error instanceof NotRegularFileError || isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}

function readProcessActivity(
  state: RolloutState,
  seat: SeatName,
  options: { query: SeatLookup | undefined; rules: ActivityRecordRules },
): ActivityRecord | undefined {
  const { query, rules } = options;
  const process = processOf(state.deps, seat);
  if (query?.layout?.format !== "processRecords" || process === undefined) {
    return undefined;
  }
  const record = state.locator.readProcessRecord(query.layout, {
    ...query.lookup,
    process: harnessProcessOf(state, { layout: query.layout, lookup: query.lookup, process }),
  });
  if (record === undefined || !query.isCurrent()) {
    return undefined;
  }
  return readActivityRecord(record.text, rules);
}

interface ActivitySources {
  readonly path: string | undefined;
  readonly program: ActivityRecord | undefined;
}

interface NamingSources {
  readonly path: string | undefined;
  readonly sessionId: string | undefined;
}

interface ActivityRequest {
  readonly record: ActivityRecordRules | undefined;
  readonly shouldLocate: boolean;
}

// Resolve ownership once per synchronous read, never across orders. Each result
// still rechecks that the process and its profile roots are current before use.
function readForActivity(state: RolloutState, seat: SeatName, options: ActivityRequest): ActivitySources {
  const seatLookup = lookupOf(state.deps, seat);
  let program: ActivityRecord | undefined;
  if (options.record !== undefined) {
    program = readProcessActivity(state, seat, { query: seatLookup, rules: options.record });
  }
  let path: string | undefined;
  if (options.shouldLocate) {
    path = locateSource(state, seat, { seatLookup })?.path;
  }
  return { path, program };
}

function createTranscriptAdapter(deps: TranscriptAdapterDeps): TranscriptPort & {
  readForActivity(seat: SeatName, ask: ActivityRequest): ActivitySources;
  readForNaming(seat: SeatName, shouldLocate: boolean): NamingSources;
  inspectSession(seat: SeatName): SessionInspection;
  sessionTarget(seat: SeatName): SessionTarget;
  bindSession(
    seat: SeatName,
    options: { readonly selection: string; readonly sessionId?: string | undefined },
  ):
    | { readonly ok: true; readonly result: SessionInspection }
    | { readonly ok: false; readonly reason: string };
  /** Undefined when the file holds no reply in reach, or cannot be read: status then falls back to the screen. */
  readLatestAssistantText(path: string): string | undefined;
  /**
   * The session a `dayFolders` or `sessionFiles` seat runs now, found as `locate` finds it, and recorded
   * the same way when found from the process.
   */
  runningSession(
    seat: SeatName,
  ): { readonly sessionId: string; readonly process: SeatProcess | undefined } | undefined;
} {
  const state = createRolloutState(deps);
  const counter = createTurnCounter();
  const port: TranscriptPort = {
    normalize: (text: string): string => normalizeTranscriptText(text),
    keepsTranscript: (seat: SeatName): boolean => keepsTranscript(deps, seat),
    locate: (seat: SeatName, sessionId?: string): TranscriptSource | undefined =>
      locateSource(state, seat, { seatLookup: lookupOf(deps, seat), nativeSessionId: sessionId }),
    size: (path: string): number | undefined => byteSize(path),
    countMatches: (
      path: string,
      options: {
        readonly fromByte: number;
        readonly toByte: number;
        readonly normalized: string;
        readonly nativeMessageId?: string | undefined;
      },
    ): number =>
      counter.countUserTurns(path, {
        from: Math.max(0, options.fromByte),
        to: options.toByte,
        normalized: options.normalized,
        nativeMessageId: options.nativeMessageId,
      }),
  };
  return Object.assign(Object.create(null), port, {
    readForActivity: (seat: SeatName, ask: ActivityRequest): ActivitySources =>
      readForActivity(state, seat, ask),
    readForNaming: (seat: SeatName, shouldLocate: boolean): NamingSources => {
      const seatLookup = lookupOf(deps, seat);
      const sessionId = runningSessionOf(state, seat, { seatLookup })?.sessionId;
      let path: string | undefined;
      if (shouldLocate) {
        path = locateSource(state, seat, { seatLookup })?.path;
      }
      return { path, sessionId };
    },
    inspectSession: (seat: SeatName): SessionInspection =>
      inspectSession(state, seat, { query: sessionQueryOf(deps, seat) }).result,
    sessionTarget: (seat: SeatName): SessionTarget =>
      inspectSessionTarget(state, seat, { query: sessionQueryOf(deps, seat) }),
    bindSession: (
      seat: SeatName,
      options: { readonly selection: string; readonly sessionId?: string | undefined },
    ):
      | { readonly ok: true; readonly result: SessionInspection }
      | { readonly ok: false; readonly reason: string } =>
      bindInspectedSession(state, seat, {
        ...options,
        query: sessionQueryOf(deps, seat),
      }),
    runningSession: (
      seat: SeatName,
    ): { readonly sessionId: string; readonly process: SeatProcess | undefined } | undefined =>
      runningSessionOf(state, seat, { seatLookup: lookupOf(deps, seat) }),
    readLatestAssistantText: (path: string): string | undefined => readLatestReply(path),
  });
}

export type { KnownSeatProcess, ProcessPlace, TranscriptAdapterDeps } from "./transcript-seats.types.ts";
export { createTranscriptAdapter };
