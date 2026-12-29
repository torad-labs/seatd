import type { RespawnChange, SpawnedSeat } from "#features/seats/seat.service.ts";
import type { SeatExit } from "#features/seats/seat.types.ts";
import { scopeNamed } from "#kernel/_seat-names.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { settle } from "./_pipe-seat-world.ts";
import { exitsHeard, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";

/*
 * What the seat service's tests share: the numbers the seat world runs with, named for what they are,
 * and the small readers and drivers more than one of the tests use. A fixture used by one file lives in
 * that file.
 */

const BASE_SHA_DIGITS = 40;

const encoder = new TextEncoder();

/** The canonical grid a seat starts at, and the grid a resize test moves it to. */
export const CANONICAL_COLS = 80;
export const CANONICAL_ROWS = 24;
export const RESIZED_COLS = 120;
export const RESIZED_ROWS = 40;

/** How long the seat world waits to retry a failed scope stop, and how many stops it tries (`seatLimitsOf`). */
export const STOP_RETRY_DELAY_MS = 2000;
export const STOP_ATTEMPT_LIMIT = 5;

/** How long a spawn, a capacity wait and the daemon's start wait for a survivor scan in the seat world (`seatLimitsOf`). */
export const SCAN_WAIT_MS = 1200;

/** More scope-stop failures than the attempt limit allows, so no stop ever succeeds. */
export const STOP_FAILURES_WITHOUT_END = 100;

/** How long a stuck seat waits between background tries to end what it left. */
export const STUCK_SCOPE_HEAL_MS = 30_000;

/** A wait far past the last retry, to show that nothing more happens. */
export const LONG_AFTER_RETRIES_MS = 10_000;

/** How long a terminal stamp that could not be written waits before the clock writes it again. */
export const STAMP_RETRY_DELAY_MS = 5000;

/** The deadline a drain is given. */
export const DRAIN_DEADLINE_MS = 15_000;

/** How many natural exits the seat list keeps. */
export const LISTED_EXITS_LIMIT = 64;

/** An exit with the code 0, which is how a seat's process ends when nothing went wrong. */
export const NATURAL_EXIT: SeatExit = { code: 0, signal: undefined };

/** The exit a SIGKILLed process reports, which is the exit a kill publishes: only what the process itself reported. */
export const KILL_EXIT: SeatExit = { code: undefined, signal: "SIGKILL" };

/** A labeled episode's labels as the spawn's parse leaves them, protocol 1's lineage mapped in. */
export const LABELS: Readonly<Record<string, string>> = {
  episodeLabel: "ep-1",
  "policyLineage.modelId": "claude-opus-5",
  "policyLineage.baseSha": "b".repeat(BASE_SHA_DIGITS),
  "policyLineage.seed": "42",
  run: "nightly-12",
};

/** A respawn that changes nothing of what the seat last ran with. */
export const NO_CHANGE: RespawnChange = {
  argv: undefined,
  workDir: undefined,
  env: undefined,
  unsetEnv: undefined,
  shouldRemainOnExit: undefined,
  outputLog: undefined,
  requester: spawnRequest("lab-1").requester,
};

export function bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

/** A seat scope a previous daemon run left running. */
export const OLD_SCOPE: ScopeName = scopeNamed("seatd-spawn-old-0000abcd.scope");

/** The scope a capped seat's process runs in. */
export function scopeOf(world: SeatWorld, seat: SpawnedSeat): ScopeName {
  const scope = world.processOf(seat).spec.scope?.scope;
  if (scope === undefined) {
    throw new Error(`${seat.seat} ran without a scope`);
  }
  return scope;
}

/** The episode a spawn opened. */
export function episodeOf(spawned: SpawnedSeat): EpisodeId {
  if (spawned.episode === undefined) {
    throw new Error(`${spawned.seat} spawned with no episode`);
  }
  return spawned.episode;
}

export function screenSize(world: SeatWorld, seat: SeatName): readonly number[] | undefined {
  const cells = world.screens.readCells(seat);
  if (!cells.ok) {
    return;
  }
  return [cells.value[0]?.length ?? 0, cells.value.length];
}

export function frameOf(world: SeatWorld, seat: SeatName): string | undefined {
  const frame = world.screens.readFrame(seat);
  if (!frame.ok) {
    return;
  }
  return frame.value.frame;
}

/** Spawns, then ends the process naturally, with the code 0 unless `exit` says, and waits until an observer hears it. */
export async function exitNaturally(
  world: SeatWorld,
  raw: string,
  { exit = NATURAL_EXIT }: { readonly exit?: SeatExit } = {},
): Promise<SpawnedSeat> {
  const seat = await world.spawned(spawnRequest(raw));
  const watched = world.watch(seat.seat);
  world.processOf(seat).exit(exit);
  await until(() => exitsHeard(watched).length === 1);
  return seat;
}

/**
 * Runs the scope stop's retries on the clock, after its first attempt, the last stop asked for so far, and up to
 * `lastAttempt`: each waits out the retry delay, then for the stop it triggers to answer. Each answer is what the
 * clock's next step waits for, so they are awaited in order.
 */
export async function runStopRetries(world: SeatWorld, lastAttempt: number): Promise<void> {
  const before = world.scopes.stops.length - 1;
  for (let attempt = 2; attempt <= lastAttempt; attempt += 1) {
    world.clock.advance(STOP_RETRY_DELAY_MS);
    await until(() => world.scopes.stops.length === before + attempt);
    await settle();
  }
}
