import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { ExactProcess, PidOnly, Presence } from "@seatd/host/process-signals.port";
import { specFor } from "#features/seats/_held-terminals-world.ts";
import { createHeldTerminals, DEFAULT_HOLDING_LIMITS } from "#features/seats/held-terminals.service.ts";
import {
  createTerminalHolderMemory,
  type TerminalHolderMemory,
} from "#features/seats/terminal-holder.memory.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import { createMemoryLogger, type MemoryLogLine } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { createSeatWorld, type SeatWorld, seatNamed, until } from "./_seat-world.ts";

/*
 * A terminal the holder still holds whose seat's episode has ended, as one spawned without `detached` has once its
 * caller's connection closed, found by the next daemon's take-over. It is released, a hang-up, and the scope its run
 * recorded is then stopped; its process is reported ended only once its life is read ended after that stop.
 */

const FIRST_HOLDER_PID = 8000;
const HOLDER_PID = 600;
const REPLAY_BYTES = 2048;
const SEAT = seatNamed("eli-1");
const ANOTHER_RUN_PID = 9100;
const ENDED = "a held terminal no seat owns was hung up and its scope stopped; its process has ended";
const NOT_PROVEN = "a held terminal no seat owns was hung up, but its process is not proven ended";
const NO_SCOPE = "a held terminal no seat owns was hung up; no ended run of its recorded a scope to stop";

function scopeNamed(raw: string): ScopeName {
  const parsed = parseScopeName(raw);
  if (!parsed.ok) {
    throw new Error(`not a scope name: ${raw}`);
  }
  return parsed.value;
}

const SCOPE = scopeNamed("seatd-spawn-eli-1-0a1.scope");
const ANOTHER_SCOPE = scopeNamed("seatd-spawn-eli-1-0b2.scope");

function holdingOn(
  holder: TerminalHolderMemory,
  edges: { readonly clock: ManualClock; readonly lives: ProcessSignalsMemory },
): ReturnType<typeof createHeldTerminals> {
  return createHeldTerminals({
    holder,
    clock: edges.clock,
    logger: createMemoryLogger(),
    limits: DEFAULT_HOLDING_LIMITS,
    processes: edges.lives,
  });
}

/** One ended episode of the seat: its run's pid and scope. */
function endedEpisode(world: SeatWorld, run: { readonly pid: number; readonly scope: ScopeName }): void {
  const id = world.episodes.open({
    seat: SEAT,
    provider: "/usr/bin/claude",
    pid: run.pid,
    scope: run.scope,
    startedAt: world.clock.now(),
    label: undefined,
    labels: NO_LABELS,
  });
  world.episodes.stampTerminal(id, {
    reason: "faultTruncated",
    at: world.clock.now(),
    exit: undefined,
    cause: "its caller's connection closed",
  });
}

/**
 * The host as the daemon reads it, where a process inside a scope ends once its scope has stopped, as a stop's kill
 * ends it. A leader outside its scope does not.
 */
function hostEndingWithScope(
  lives: ProcessSignalsMemory,
  inScope: { readonly pids: ReadonlySet<number>; isStopped(): boolean },
): ProcessSignalsMemory {
  return {
    ...lives,
    presenceOf: (target: ExactProcess | PidOnly): Presence => {
      if (inScope.pids.has(target.pid) && inScope.isStopped()) {
        return "gone";
      }
      return lives.presenceOf(target);
    },
  };
}

/** What the next daemon's take-over left: the holder, the host's processes, and the daemon's world. */
interface TakenOver {
  readonly holder: TerminalHolderMemory;
  readonly lives: ProcessSignalsMemory;
  readonly world: SeatWorld;
  /** The life of the seat's process, as the host started it. */
  readonly life: ExactProcess;
}

/**
 * A seat's process started on the holder by one daemon, whose episode `recorded` writes, taken over by the next.
 * Answers once the take-over has said what came of the terminal.
 */
async function takenOverAfter(
  recorded: (world: SeatWorld, pid: number) => void,
  leader: { readonly isInScope: boolean; readonly hasExited?: boolean } = { isInScope: true },
): Promise<TakenOver> {
  const clock = createManualClock();
  const lives = createProcessSignalsMemory();
  lives.run(HOLDER_PID);
  const holder = createTerminalHolderMemory({
    firstPid: FIRST_HOLDER_PID,
    holderPid: HOLDER_PID,
    replayBytes: REPLAY_BYTES,
    now: () => clock.now(),
  });
  const first = holdingOn(holder, { clock, lives });
  await first.takeOver();
  const started = await first.launcher.spawn(specFor(SEAT));
  if (!started.ok) {
    throw new Error("spawn on memory holder failed");
  }
  const { pid } = started.value;
  const life = lives.run(pid);
  first.detach();
  if (leader.hasExited === true) {
    // It exited while no daemon was connected: the holder keeps its exit, and reaped it.
    holder.terminals[0]?.end({ code: 0, signal: undefined });
    lives.end(pid);
  }
  const pids = new Set<number>();
  if (leader.isInScope) {
    pids.add(pid);
  }
  const host = hostEndingWithScope(lives, { pids, isStopped: () => !world.scopes.running.includes(SCOPE) });
  const world = createSeatWorld({ holding: holdingOn(holder, { clock, lives }), lives: host });
  recorded(world, pid);
  await world.seats.takeOver();
  await until(() => world.logger.lines().some((line) => line.message.includes("no seat owns was hung up")));
  return { holder, lives, world, life };
}

function linesSaying(world: SeatWorld, message: string): readonly MemoryLogLine[] {
  return world.logger.lines().filter((line) => line.message === message);
}

describe("a held terminal whose seat's episode has ended, at the next daemon's take-over", () => {
  test("is hung up, and its run's scope is stopped; a process that ended is reported ended", async () => {
    const { holder, world } = await takenOverAfter((seen: SeatWorld, pid: number): void => {
      seen.scopes.seedSurvivor(SCOPE);
      endedEpisode(seen, { pid, scope: SCOPE });
    });
    expect(holder.terminals).toEqual([]);
    expect(world.scopes.stops).toEqual([SCOPE]);
    expect(world.scopes.running).not.toContain(SCOPE);
    expect(linesSaying(world, ENDED)).toHaveLength(1);
    expect(linesSaying(world, NOT_PROVEN)).toEqual([]);
  });

  test("a process still running once its scope's stop answered is not reported ended", async () => {
    const outsideItsScope = { isInScope: false };
    const { lives, world, life } = await takenOverAfter((seen: SeatWorld, run: number): void => {
      seen.scopes.seedSurvivor(SCOPE);
      endedEpisode(seen, { pid: run, scope: SCOPE });
    }, outsideItsScope);
    // Nothing but the scope's stop ends it: no signal goes to its life by another way.
    expect(lives.presenceOf(life)).toBe("alive");
    expect(lives.sent).toEqual([]);
    expect(world.scopes.stops).toEqual([SCOPE]);
    expect(linesSaying(world, ENDED)).toEqual([]);
    expect(linesSaying(world, NOT_PROVEN).map((line) => line.fields?.reclaim)).toEqual([
      world.scopes.reclaimCommandOf([SCOPE]),
    ]);
  });

  test("a failed scope stop is not reported as the run's end, though its leader had exited", async () => {
    const exitedUnheard = { isInScope: true, hasExited: true };
    const { world } = await takenOverAfter((seen: SeatWorld, pid: number): void => {
      seen.scopes.seedSurvivor(SCOPE);
      seen.scopes.failNextStops(1);
      endedEpisode(seen, { pid, scope: SCOPE });
    }, exitedUnheard);
    expect(world.scopes.running).toContain(SCOPE);
    expect(linesSaying(world, ENDED)).toEqual([]);
    expect(linesSaying(world, NOT_PROVEN).map((line) => line.fields?.scopeStop)).toEqual(["failed"]);
  });

  test("the scope of another, later run of the seat is never stopped", async () => {
    const { holder, world } = await takenOverAfter((seen: SeatWorld, pid: number): void => {
      seen.scopes.seedSurvivor(SCOPE);
      seen.scopes.seedSurvivor(ANOTHER_SCOPE);
      endedEpisode(seen, { pid, scope: SCOPE });
      endedEpisode(seen, { pid: ANOTHER_RUN_PID, scope: ANOTHER_SCOPE });
    });
    expect(holder.terminals).toEqual([]);
    expect(world.scopes.stops).toEqual([]);
    expect(linesSaying(world, NO_SCOPE)).toHaveLength(1);
  });
});
