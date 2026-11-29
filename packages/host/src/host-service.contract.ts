import { describe, expect, test } from "bun:test";
import type { ManagerMessage, ToldMessage } from "./host-service.memory.ts";
import type { HostService } from "./host-service.port.ts";

/*
 * What every HostService promises (.dev/plans/macos-support, milestone 05), stated once and run against each
 * implementation: the memory one everywhere, systemd's notifications on Linux, macOS's launchd and the kernel alarm
 * on a Mac (milestone 12). The world plays the manager: it starts services as the manager would, and records what
 * reaches it and when.
 */

/** The limit the suite's watchdog is armed with: long enough for a loaded host to beat at its interval. */
const LIMIT_MS = 900;
/** How many beats the suite sends at the interval before it stops. */
const BEATS = 3;
/** How far past the limit the suite waits once the beats stop, so the miss is a miss on a loaded host too. */
const PAST_LIMIT_MS = 300;

/** Runs one test in a world of its own: integration tests run concurrently (bunfig.toml), so none is shared. */
async function inWorld(
  makeWorld: () => ManagerWorld,
  body: (world: ManagerWorld) => Promise<void>,
): Promise<void> {
  const world = makeWorld();
  try {
    await body(world);
  } finally {
    world.end();
  }
}

function messagesOf(world: ManagerWorld): readonly ManagerMessage[] {
  return world.received().map((told) => told.message);
}

/** The longest the manager went without a beat: between two, and from the last one to now. */
function longestSilence(world: ManagerWorld): number {
  const beats = world
    .received()
    .filter((told) => told.message === "heartbeat")
    .map((told) => told.at);
  const ends = [...beats, world.now()];
  return Math.max(...ends.slice(1).map((at, index) => at - (ends[index] ?? at)));
}

function readinessTests(makeWorld: () => ManagerWorld): void {
  // With a watchdog, since launchd's readiness is the watchdog's first arming: a job is up once it is started.
  test("ready reaches the manager once, however often it is called", () =>
    inWorld(makeWorld, async (world) => {
      const service = world.managed(LIMIT_MS);
      expect(service.isManaged).toBe(true);
      expect((await service.ready()).ok).toBe(true);
      expect((await service.ready()).ok).toBe(true);
      expect((await service.stopping()).ok).toBe(true);
      await world.pass(LIMIT_MS / BEATS);
      expect(messagesOf(world)).toEqual(["ready", "stopping"]);
    }));

  test("every variable the manager set to run the service is one the service does not hand on", () =>
    inWorld(makeWorld, (world) => {
      const service = world.managed(LIMIT_MS);
      expect(world.managerVariables().filter((name) => !service.ownVariables.includes(name))).toEqual([]);
      return Promise.resolve();
    }));
}

function watchdogTests(makeWorld: () => ManagerWorld): void {
  test("with a watchdog of N ms the limit is N and the interval below it; with none, both are undefined", () =>
    inWorld(makeWorld, (world) => {
      const armed = world.managed(LIMIT_MS);
      expect(armed.watchdogLimit()).toBe(LIMIT_MS);
      expect(armed.watchdogInterval()).toBeGreaterThan(0);
      expect(armed.watchdogInterval()).toBeLessThan(LIMIT_MS);
      const unarmed = world.managed();
      expect(unarmed.watchdogLimit()).toBeUndefined();
      expect(unarmed.watchdogInterval()).toBeUndefined();
      return Promise.resolve();
    }));

  test("beats at the interval keep the process alive in the manager's eyes, and a stop is a missed limit", () =>
    inWorld(makeWorld, async (world) => {
      const service = world.managed(LIMIT_MS);
      const interval = service.watchdogInterval() ?? LIMIT_MS;
      expect((await service.ready()).ok).toBe(true);
      for (let beat = 0; beat < BEATS; beat += 1) {
        expect((await service.heartbeat()).ok).toBe(true);
        await world.pass(interval);
      }
      expect((await service.heartbeat()).ok).toBe(true);
      await world.pass(0);
      expect(messagesOf(world).filter((message) => message === "heartbeat")).toHaveLength(BEATS + 1);
      expect(longestSilence(world)).toBeLessThan(LIMIT_MS);
      await world.pass(LIMIT_MS + PAST_LIMIT_MS);
      expect(longestSilence(world)).toBeGreaterThan(LIMIT_MS);
    }));
}

function unmanagedTests(makeWorld: () => ManagerWorld): void {
  test("with no manager nothing is managed, every call answers ok, and nothing reaches anyone", () =>
    inWorld(makeWorld, async (world) => {
      const service = world.unmanaged();
      expect(service.isManaged).toBe(false);
      expect((await service.ready()).ok).toBe(true);
      expect((await service.heartbeat()).ok).toBe(true);
      expect((await service.stopping()).ok).toBe(true);
      expect(service.watchdogInterval()).toBeUndefined();
      expect(service.watchdogLimit()).toBeUndefined();
      await world.pass(LIMIT_MS / BEATS);
      expect(world.received()).toEqual([]);
    }));
}

/** A manager for one test: it starts services, and keeps what reaches it. */
export interface ManagerWorld {
  /** A service this manager runs, with a watchdog of `watchdogLimitMs` when one is given. */
  managed(watchdogLimitMs?: number): HostService;
  /** A service no manager runs. */
  unmanaged(): HostService;
  /** The variables the manager set to run its services, which they must not hand on. */
  managerVariables(): readonly string[];
  /** Everything that reached the manager so far, in order, with when it arrived. */
  received(): readonly ToldMessage[];
  /** Lets `ms` pass on the world's clock. */
  pass(ms: number): Promise<void>;
  now(): number;
  end(): void;
}

/** Registers the suite under `subject` against the worlds `makeWorld` makes, one per test. */
export function hostServiceContract(subject: string, makeWorld: () => ManagerWorld): void {
  describe(`HostService: ${subject}`, () => {
    readinessTests(makeWorld);
    watchdogTests(makeWorld);
    unmanagedTests(makeWorld);
  });
}
