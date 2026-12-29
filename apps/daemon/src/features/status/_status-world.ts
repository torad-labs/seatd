import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createStatusService, type StatusService } from "./status.service.ts";
import type {
  StatusFailure,
  StatusProcessSnapshot,
  StatusResult,
  StoredDeclaration,
} from "./status.types.ts";
import {
  createStatusDeclarationsMemory,
  type StatusDeclarationsMemory,
} from "./status-declarations.memory.ts";
import { createStatusEpisodesMemory, type StatusEpisodesMemory } from "./status-episodes.memory.ts";
import { createStatusProcessMemory, type StatusProcessMemory } from "./status-process.memory.ts";
import { createStatusScreenMemory, type StatusScreenMemory } from "./status-screen.memory.ts";
import { createStatusTranscriptMemory, type StatusTranscriptMemory } from "./status-transcript.memory.ts";

export interface Harness {
  readonly service: StatusService;
  readonly processMemory: StatusProcessMemory;
  readonly screenMemory: StatusScreenMemory;
  readonly episodesMemory: StatusEpisodesMemory;
  readonly declarationsMemory: StatusDeclarationsMemory;
  readonly transcriptMemory: StatusTranscriptMemory;
  /** The clock status keeps its readings by, which a test moves on. */
  readonly clock: ManualClock;
}

/** A process that is running, under the first pid. */
export const LIVE_PROCESS: StatusProcessSnapshot = {
  pid: 1,
  hasExited: false,
  exitCode: undefined,
  signal: undefined,
};

export function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

export function createHarness(): Harness {
  const processMemory = createStatusProcessMemory();
  const screenMemory = createStatusScreenMemory();
  const episodesMemory = createStatusEpisodesMemory();
  const declarationsMemory = createStatusDeclarationsMemory();
  const transcriptMemory = createStatusTranscriptMemory();
  const clock = createManualClock();
  const service = createStatusService({
    process: processMemory,
    screen: screenMemory,
    episodes: episodesMemory,
    declarations: declarationsMemory,
    transcript: transcriptMemory,
    clock,
  });
  return {
    service,
    processMemory,
    screenMemory,
    episodesMemory,
    declarationsMemory,
    transcriptMemory,
    clock,
  };
}

export function declarationFor(seat: SeatName, extra: Partial<StoredDeclaration> = {}): StoredDeclaration {
  return {
    seat,
    provider: "claude",
    workDir: "/home/m/x",
    model: undefined,
    effort: "high",
    extraArgs: [],
    harnessSessionId: undefined,
    ...extra,
  };
}

/** The status a reply carried; the test fails with the failure when the reply was one. */
export function statusValue(result: Result<StatusResult, StatusFailure>): StatusResult {
  if (!result.ok) {
    throw new Error(`status failed as ${result.error.kind} for ${result.error.seat}`);
  }
  return result.value;
}

/** The failure a reply carried; the test fails when the reply was a status. */
export function statusFailure(result: Result<StatusResult, StatusFailure>): StatusFailure {
  if (result.ok) {
    throw new Error(`status succeeded for ${result.value.seat}`);
  }
  return result.error;
}
