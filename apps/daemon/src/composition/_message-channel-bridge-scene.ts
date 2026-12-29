import { createManualClock } from "@seatd/host/manual-clock.memory";
import { hostPidDomain } from "#adapters/transcripts/_message-channel-files.ts";
import { claudeRecordedStartOf, processScopeFixture } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { writeFile } from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { HarnessProfile, TranscriptLayout } from "#features/harnesses/harness.types.ts";
import { createPipeInputs, type PipeInputs } from "#features/seats/seat-pipe-input.service.ts";
import { createSessionBindingRepositoryMemory } from "#features/sessions/session-binding.repository.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { claudeStartForms } from "./_message-channel-fixtures.ts";
import { episodeId } from "./_seats-fixtures.ts";
import { createMessageChannels } from "./message-channels.ts";

/*
 * A pipe seat whose program is one real process with the session record a test writes for it: the daemon's message
 * channels over the host's own process facts, real pipe inputs and a manual clock.
 */

const STARTED_AT_MS = 1000;
/** The session the seat's process runs. */
const SESSION = episodeId(1);
/** Past the wait a new daemon keeps before its first native reservation. */
const COLD_START_ADVANCE_MS = 60_000;
const TOKEN_DIGITS = 64;
const SEAT_TOKEN = "a".repeat(TOKEN_DIGITS);

function layoutFor(home: string): TranscriptLayout {
  return {
    format: "processRecords",
    recordsDir: `${home}/.claude/sessions`,
    projectsDir: `${home}/.claude/projects`,
    procStartForms: claudeStartForms(),
  };
}

interface BridgeScene {
  readonly seat: SeatName;
  readonly pid: number;
  readonly clock: ReturnType<typeof createManualClock>;
  readonly pipeInputs: PipeInputs;
  readonly sessions: ReturnType<typeof createTranscriptAdapter>;
  readonly channels: ReturnType<typeof createMessageChannels>;
}

function buildBridgeScene(options: {
  readonly home: string;
  readonly seat: SeatName;
  readonly process: { readonly pid: number; readonly startedAtMs: number };
  readonly record: Readonly<Record<string, unknown>>;
}): BridgeScene {
  const scope = processScopeFixture([options.process]);
  const owner = { ...options.process, scope: scope.scope, startedAtMs: STARTED_AT_MS };
  const pidDomain = hostPidDomain();
  writeFile(
    `${options.home}/.claude/sessions/${options.process.pid}.json`,
    JSON.stringify({
      pid: options.process.pid,
      cwd: options.home,
      startedAt: STARTED_AT_MS,
      procStart: claudeRecordedStartOf(options.process.pid),
      pidDomain,
      version: "2.1.330",
      ...options.record,
    }),
  );
  const clock = createManualClock(STARTED_AT_MS);
  const pipeInputs = createPipeInputs({
    generation: "channel",
    quiesced: new AbortController().signal,
    clock,
    runningOf: (name: SeatName) => {
      if (name === options.seat) {
        return { token: SEAT_TOKEN, session: SESSION };
      }
    },
  });
  const sessions = createTranscriptAdapter({
    homeDir: options.home,
    processObserver: scope.observer,
    sessionBindings: createSessionBindingRepositoryMemory(),
    getDeclaration: () => ({ provider: "claude", workDir: options.home }),
    layoutOf: () => layoutFor(options.home),
    getProcess: () => owner,
    listSeatProcesses: () => [],
  });
  const channels = createMessageChannels({
    clock,
    homeDir: options.home,
    observer: scope.observer,
    pidDomain,
    sessions,
    pipeInputs,
    isPipeSeat: (name: SeatName): boolean => name === options.seat,
    processOf: () => owner,
    envOf: () => ({}),
    harnessOf: (): HarnessProfile => ({
      ...builtInProfileOf("claude"),
      transcripts: layoutFor(options.home),
    }),
  });
  return { seat: options.seat, pid: options.process.pid, clock, pipeInputs, sessions, channels };
}

export type { BridgeScene };
export { buildBridgeScene, COLD_START_ADVANCE_MS, SEAT_TOKEN, SESSION, TOKEN_DIGITS };
