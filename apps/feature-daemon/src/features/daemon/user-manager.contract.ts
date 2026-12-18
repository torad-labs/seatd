import { describe, expect, test } from "bun:test";
import type { UserManager } from "./user-manager.port.ts";

/*
 * What every UserManager promises (.dev/plans/macos-support, milestone 12), stated once and run against each
 * implementation: the memory one, systemd's through a stand-in systemctl, launchd's on a Mac. The world plays the
 * manager in each state the daemon's stop can meet it in, and counts the questions that reach it.
 */

/** Timer slack on a loaded host, past the adapter's own limit. */
const SLACK_MS = 500;

async function inWorld(
  makeWorld: () => UserManagerWorld,
  body: (world: UserManagerWorld) => Promise<void>,
): Promise<void> {
  const world = makeWorld();
  try {
    await body(world);
  } finally {
    await world.end();
  }
}

function answerTests(makeWorld: () => UserManagerWorld, options: UserManagerContractOptions): void {
  test("unmanaged, the answer is false and the manager is not asked", () =>
    inWorld(makeWorld, async (world) => {
      expect(await (await world.unmanaged()).isStopping()).toBe(false);
      expect(await world.asked()).toBe(0);
    }));

  if (options.canStageStoppingEverything) {
    test("while the manager stops everything, the answer is true", () =>
      inWorld(makeWorld, async (world) => {
        expect(await (await world.managed("stoppingEverything")).isStopping()).toBe(true);
      }));
  }

  test("while the manager runs, and while it stops one job only, the answer is false", () =>
    inWorld(makeWorld, async (world) => {
      expect(await (await world.managed("running")).isStopping()).toBe(false);
      expect(await (await world.managed("stoppingOne")).isStopping()).toBe(false);
    }));
}

function failureTests(makeWorld: () => UserManagerWorld): void {
  test("a manager that does not answer costs at most the adapter's limit, and the answer is false", () =>
    inWorld(makeWorld, async (world) => {
      const silent = await world.managed("silent");
      const startedAt = world.now();
      const answer = silent.isStopping();
      await world.pass(world.limitMs);
      expect(await answer).toBe(false);
      expect(world.now() - startedAt).toBeLessThan(world.limitMs + SLACK_MS);
    }));

  test("the call never rejects: a manager that cannot be reached answers false", () =>
    inWorld(makeWorld, async (world) => {
      const unreachable = await world.managed("unreachable");
      // Awaited plainly, not through `.resolves`, which can leave an exited child unreaped (oven-sh/bun#45365).
      expect(await unreachable.isStopping()).toBe(false);
    }));
}

/**
 * The manager, as the world stages it: running; stopping one job only (the daemon's, at an ordinary restart); stopping
 * everything (a logout, a reboot, a shutdown); not answering; and not there to ask at all.
 */
export type ManagerState = "running" | "stoppingOne" | "stoppingEverything" | "silent" | "unreachable";

/** A manager for one test, and the adapter that asks it. */
export interface UserManagerWorld {
  /** How long the adapter waits for the manager's answer, in ms. */
  readonly limitMs: number;
  /** The world's clock, in ms. */
  now(): number;
  /** Lets `ms` pass on the world's clock; a world on the real clock lets it pass by itself. */
  pass(ms: number): Promise<void>;
  /** The adapter for a daemon the manager does not run. */
  unmanaged(): Promise<UserManager>;
  /** The adapter for a daemon the manager runs, with the manager in `state`. */
  managed(state: ManagerState): Promise<UserManager>;
  /** How many questions reached the manager so far. */
  asked(): Promise<number>;
  end(): Promise<void>;
}

/** What a world can stage. A manager stops everything only at a logout on launchd, which no test can stage. */
export interface UserManagerContractOptions {
  readonly canStageStoppingEverything: boolean;
}

/** Registers the suite under `subject` against the worlds `makeWorld` makes, one per test. */
export function userManagerContract(
  subject: string,
  makeWorld: () => UserManagerWorld,
  options: UserManagerContractOptions,
): void {
  describe(`UserManager: ${subject}`, () => {
    answerTests(makeWorld, options);
    failureTests(makeWorld);
  });
}
