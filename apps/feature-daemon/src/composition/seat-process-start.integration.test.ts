import { expect, test } from "bun:test";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { processScopeFixture } from "#adapters/transcripts/_process-scope-fixtures.ts";
import {
  claudeTranscriptPath,
  jsonLines,
  withAsyncHome,
  writeFile,
} from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { holdRollouts } from "#adapters/transcripts/_transcript-rollouts.ts";
import { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import type { ProcessRecordsLayout } from "#adapters/transcripts/transcript-locator.adapter.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { HOLDING, SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld } from "./_seat-world.ts";
import { createSeatProcessReader } from "./fleet-bridges.ts";
import { type LeaderStart, leaderStartOfHost, leaderStartOfObserver } from "./seat-process-start.ts";

/*
 * A pipe seat whose process ran long before this daemon opened its episode, as one a restart took over: its caller
 * registered it three hours after it began. Claude Code dated its record of the process by when the process began, so
 * the seat's transcript is found from that record only once the seat's process is dated by the kernel's start. The
 * process is real, read through the host's own facts in a scripted scope; the seat service and the transcript lookup
 * are the daemon's own, and the clock is the world's. The daemon dates the leader from its one read of the host
 * (`leaderStartOfHost`); a test's scripted observer dates it as well (`leaderStartOfObserver`).
 */

const LAYOUT: ProcessRecordsLayout = {
  format: "processRecords",
  recordsDir: ".claude/sessions",
  projectsDir: ".claude/projects",
};
const WORK_DIR = "/home/m/eli";
const LIVE = "e2955dba-0000-4000-8000-000000000002";
/** How long after the process began the daemon opened the seat's episode. */
const REGISTERED_LATER_MS = 10_800_000;
/** How long before this process began an earlier process with its pid recorded its own start. */
const EARLIER_LIFE_MS = 60_000;
/**
 * How early the kernel's date of a start may read: the boot's whole second plus the start's whole seconds after it,
 * as `ps` dates it, each cut down by up to a second.
 */
const DATED_EARLY_MS = 2000;
/** How late it may read: never after the process began. */
const DATED_LATE_MS = 1000;
/** More members than any walk of a scope reads, and pids far past any this host hands out. */
const CROWD = 4096;
const CROWD_FIRST_PID = 4_000_000;

interface Scene {
  readonly world: SeatWorld;
  readonly fixture: ReturnType<typeof processScopeFixture>;
  /** The leader dated as the daemon dates it: the host's facts for that one process, in the seat's scope. */
  readonly hostStart: LeaderStart;
  readonly pid: number;
  /** The scope the seat's process was started in. */
  readonly scope: ScopeName;
  /** The wall clock read just before the process was spawned. */
  readonly spawnedAtMs: number;
  readonly livePath: string;
}

/** Claude Code's record of the process and the session it runs, written as the process began. */
function writeRecord(
  homeDir: string,
  process: { readonly pid: number; readonly startedAtMs: number },
): string {
  writeFile(
    `${homeDir}/${LAYOUT.recordsDir}/${process.pid}.json`,
    JSON.stringify({ pid: process.pid, cwd: WORK_DIR, sessionId: LIVE, startedAt: process.startedAtMs }),
  );
  const livePath = claudeTranscriptPath(homeDir, WORK_DIR, LIVE);
  writeFile(livePath, jsonLines([{ type: "user", uuid: "u-live", message: { content: "go" } }]));
  return livePath;
}

function lookupOf(
  scene: Scene,
  homeDir: string,
  leaderStart: LeaderStart | undefined,
): ReturnType<typeof createTranscriptAdapter> {
  return createTranscriptAdapter({
    processObserver: scene.fixture.observer,
    homeDir,
    layoutOf: () => LAYOUT,
    getDeclaration: () => ({ provider: "claude", workDir: WORK_DIR }),
    getProcess: createSeatProcessReader({
      seats: scene.world.seats,
      episodes: scene.world.episodes,
      leaderStart,
    }),
  });
}

/** Runs `run` on the seat, whose service knows its process as a life on `lives`, where one is given, and by its pid else. */
async function withScene(
  recordedStartOffsetMs: number,
  run: (scene: Scene, homeDir: string) => void,
  lives?: ProcessSignalsMemory,
): Promise<void> {
  await withAsyncHome(async (homeDir: string): Promise<void> => {
    await using held = await holdRollouts([]);
    const world = createSeatWorld({
      isCapping: true,
      holding: HOLDING,
      ...(lives !== undefined && { lives }),
    });
    world.clock.advance(held.process.startedAtMs + REGISTERED_LATER_MS - world.clock.now());
    const seat = await started(world, { pid: held.process.pid });
    const fixture = processScopeFixture([held.process], { scope: seat.scope });
    const hostStart = leaderStartOfHost({ facts: fixture.facts, membership: fixture.membership });
    const livePath = writeRecord(homeDir, {
      pid: held.process.pid,
      startedAtMs: held.process.startedAtMs + recordedStartOffsetMs,
    });
    run(
      {
        world,
        fixture,
        hostStart,
        pid: held.process.pid,
        scope: seat.scope,
        spawnedAtMs: held.process.startedAtMs,
        livePath,
      },
      homeDir,
    );
  });
}

test("a seat registered hours after its process began finds its transcript from the record that process wrote", async () => {
  await withScene(0, (scene, homeDir) => {
    for (const leaderStart of [scene.hostStart, leaderStartOfObserver(scene.fixture.observer)]) {
      const startedAtMs = datedOf(scene, leaderStart) ?? Number.NaN;
      expect(startedAtMs).toBeGreaterThan(scene.spawnedAtMs - DATED_EARLY_MS);
      expect(startedAtMs).toBeLessThan(scene.spawnedAtMs + DATED_LATE_MS);
    }
    expect(lookupOf(scene, homeDir, undefined).locate(SEAT)).not.toEqual({ path: scene.livePath });
    expect(lookupOf(scene, homeDir, scene.hostStart).locate(SEAT)).toEqual({ path: scene.livePath });
  });
});

/** The start the seat's process is dated by, when the reader still names the seat's own pid. */
function datedOf(scene: Scene, leaderStart: LeaderStart): number | undefined {
  const dated = createSeatProcessReader({
    seats: scene.world.seats,
    episodes: scene.world.episodes,
    leaderStart,
  })(SEAT);
  if (dated?.pid !== scene.pid) {
    return undefined;
  }
  return dated.startedAtMs;
}

test("only membership in this scope dates the leader by its kernel start, even in a crowd", async () => {
  await withScene(0, (scene) => {
    scene.fixture.setMembers([]);
    expect(datedOf(scene, scene.hostStart) ?? Number.NaN).toBeGreaterThanOrEqual(
      scene.spawnedAtMs + REGISTERED_LATER_MS,
    );

    // More members than any walk of the scope reads: only the leader's own read can date it.
    scene.fixture.setMembers([
      scene.pid,
      ...Array.from({ length: CROWD }, (_, index) => CROWD_FIRST_PID + index),
    ]);
    expect(datedOf(scene, scene.hostStart) ?? Number.NaN).toBeLessThan(scene.spawnedAtMs + DATED_LATE_MS);
  });
});

test("a record an earlier process with the pid left, dated before the kernel's start, is never the seat's", async () => {
  await withScene(-EARLIER_LIFE_MS, (scene, homeDir) => {
    expect(lookupOf(scene, homeDir, scene.hostStart).locate(SEAT)).not.toEqual({ path: scene.livePath });
  });
});

test("a seat whose program moved to another scope still finds its transcript, by that program's own process", async () => {
  const run = (scene: Scene, homeDir: string): void => {
    scene.world.scopes.loseLeader(scene.scope);
    scene.fixture.setMembers([]);
    expect(scene.world.seats.hasChangedScope(SEAT)).toBe(true);
    const leaderStart = leaderStartOfObserver(scene.fixture.observer);
    expect(lookupOf(scene, homeDir, leaderStart).locate(SEAT)).toEqual({ path: scene.livePath });
  };
  await withScene(0, run, createProcessSignalsMemory());
});
