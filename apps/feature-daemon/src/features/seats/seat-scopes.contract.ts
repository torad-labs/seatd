import { describe, expect, test } from "bun:test";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { ScopeWorld } from "./_seat-scopes-world.ts";
import type { ScopeLaunch, SeatScopes } from "./seat-scopes.port.ts";

/*
 * What every SeatScopes promises (.dev/plans/macos-support, milestone 04), stated once and run against each
 * implementation: the memory one everywhere, Linux's where a user manager can start real scopes. A world starts a
 * program the way a seat's starts, with the launch's argv before it and the launch's variables, and tells the suite
 * when a process is gone, without the suite knowing how.
 */

/** How long past a scope's stop timeout its stop may take, for the fallback that ends what ignores the stop. */
const STOP_MARGIN_MS = 5000;
/** How long a survivor scan of the suite may take. */
const SCAN_TIMEOUT_MS = 5000;
const MILLIS_PER_SECOND = 1000;
/** 1 MiB, the unit the cap cases hold memory in. */
const MEBIBYTE = 1_048_576;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in the contract: ${raw}`);
  }
  return parsed.value;
}

/** The launch a prepare answers, failing the test when it answers none. */
function prepared(world: ScopeWorld, raw: string, scopes: SeatScopes = world.scopes): ScopeLaunch {
  const launch = scopes.prepare(seatNamed(raw), world.limits);
  if (launch === undefined) {
    throw new Error("prepare answered no scope, as only an operator's switch may");
  }
  return launch;
}

async function inWorld(
  makeWorld: () => ScopeWorld,
  body: (world: ScopeWorld) => Promise<void>,
): Promise<void> {
  const world = makeWorld();
  try {
    await body(world);
  } finally {
    await world.end();
  }
}

async function survivorsOf(scopes: SeatScopes): Promise<readonly ScopeName[]> {
  const scan = await scopes.listSurvivors(SCAN_TIMEOUT_MS);
  if (scan.kind !== "known") {
    throw new Error("the survivor scan did not answer");
  }
  return scan.scopes;
}

function prepareTests(makeWorld: () => ScopeWorld): void {
  test("1. prepare answers a seat scope's id, another for another seat and for a second call for one seat", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const ids = [
        prepared(world, "contract-a"),
        prepared(world, "contract-a"),
        prepared(world, "contract-b"),
      ].map((launch) => launch.scope);
      expect(ids.map((id) => parseScopeName(id).ok)).toEqual([true, true, true]);
      expect(new Set(ids).size).toBe(ids.length);
      await Promise.all(ids.map((id) => world.scopes.stop(id)));
    }));

  test("2. a program started with the launch is inside its scope, and so is the child it starts", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const launch = prepared(world, "contract-inside");
      const started = await world.start(launch, { kind: "idle" });
      const key = { id: launch.scope, leader: started.leader };
      expect(world.membership.membership(key, started.leader)).toBe("inside");
      expect(world.membership.membership(key, started.child)).toBe("inside");
    }));

  test("8. capabilities are the same value at every read", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const before = world.scopes.capabilities;
      const launch = prepared(world, "contract-capabilities");
      await world.scopes.stop(launch.scope);
      expect(world.scopes.capabilities).toEqual(before);
    }));
}

function stopTests(makeWorld: () => ScopeWorld): void {
  test("3. a stop of a running scope answers stopped, and its program and child are gone", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const launch = prepared(world, "contract-stop");
      const started = await world.start(launch, { kind: "idle" });
      expect(await world.scopes.stop(launch.scope)).toBe("stopped");
      expect([await world.isGone(started.leader), await world.isGone(started.child)]).toEqual([true, true]);
    }));

  test("4. a stop of an id that never ran answers gone, and a second stop of a stopped scope too", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const launch = prepared(world, "contract-twice");
      await world.start(launch, { kind: "idle" });
      const never = parseScopeName("seatd-spawn-contract-never-00000000.scope");
      if (!never.ok) {
        throw new Error("the never-run scope's id is not a seat scope's");
      }
      expect(await world.scopes.stop(never.value)).toBe("gone");
      expect([await world.scopes.stop(launch.scope), await world.scopes.stop(launch.scope)]).toEqual([
        "stopped",
        "gone",
      ]);
    }));

  test("5. a program that ignores the stop's signal is ended within the stop timeout and a margin", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const launch = prepared(world, "contract-stubborn");
      const started = await world.start(launch, { kind: "ignoresStop" });
      const since = world.now();
      expect(await world.scopes.stop(launch.scope)).toBe("stopped");
      expect([await world.isGone(started.leader), await world.isGone(started.child)]).toEqual([true, true]);
      const timeoutMs = (world.limits.stopTimeoutSeconds ?? 0) * MILLIS_PER_SECOND;
      expect(world.now() - since).toBeLessThan(timeoutMs + STOP_MARGIN_MS);
    }));
}

function survivorTests(makeWorld: () => ScopeWorld): void {
  test("6. a scan lists a running scope of its root and none of another's, and none once stopped", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const ours = prepared(world, "contract-ours");
      const theirs = prepared(world, "contract-theirs", world.otherRoot);
      await Promise.all([world.start(ours, { kind: "idle" }), world.start(theirs, { kind: "idle" })]);
      const listed = await survivorsOf(world.scopes);
      expect([listed.includes(ours.scope), listed.includes(theirs.scope)]).toEqual([true, false]);
      await world.scopes.stop(ours.scope);
      await world.otherRoot.stop(theirs.scope);
      expect(await survivorsOf(world.scopes)).not.toContain(ours.scope);
    }));

  test("6. a scan that cannot answer is unknown, never an empty known", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      expect(await world.unanswerable.listSurvivors(MILLIS_PER_SECOND)).toEqual({ kind: "unknown" });
    }));
}

function strayTests(makeWorld: () => ScopeWorld): void {
  test("9. a stop ends what got away from the leader, in a session of its own or under a parent that exited", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const launch = prepared(world, "contract-strays");
      const started = await world.start(launch, { kind: "strays" });
      expect(await world.scopes.stop(launch.scope)).toBe("stopped");
      const pids = [started.leader, started.child, ...(started.strays ?? [])];
      expect(await Promise.all(pids.map((pid) => world.isGone(pid)))).toEqual(pids.map(() => true));
    }));

  test("10. a stop of one scope leaves running a second scope started inside it", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const outer = prepared(world, "contract-outer");
      const inner = prepared(world, "contract-inner");
      const started = await world.start(outer, { kind: "nests", inner });
      expect(await world.scopes.stop(outer.scope)).toBe("stopped");
      expect([await world.isGone(started.leader), await world.isRunning(started.child)]).toEqual([
        true,
        true,
      ]);
      expect(await world.scopes.stop(inner.scope)).toBe("stopped");
    }));

  test("11. a member that forks while it is being stopped leaves nothing behind", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const launch = prepared(world, "contract-forks-on-stop");
      const started = await world.start(launch, { kind: "forksOnStop" });
      expect(await world.scopes.stop(launch.scope)).toBe("stopped");
      expect(await world.isGone(started.leader)).toBe(true);
      expect(await survivorsOf(world.scopes)).not.toContain(launch.scope);
    }));

  test("12. a second adapter built after the first is discarded lists and stops the first one's scope", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const launch = prepared(world, "contract-again");
      const started = await world.start(launch, { kind: "idle" });
      const again = world.again();
      expect(await survivorsOf(again)).toContain(launch.scope);
      expect(await again.stop(launch.scope)).toBe("stopped");
      expect([await world.isGone(started.leader), await world.isGone(started.child)]).toEqual([true, true]);
      expect(await survivorsOf(again)).not.toContain(launch.scope);
    }));

  test("13. a stop that names its leader ends the host's own shell and what it left under nohup", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const launch = prepared(world, "contract-system");
      const started = await world.start(launch, { kind: "system" });
      expect(await world.scopes.stop(launch.scope, started.leader)).toBe("stopped");
      const pids = [started.leader, started.child, ...(started.strays ?? [])];
      expect(await Promise.all(pids.map((pid) => world.isGone(pid)))).toEqual(pids.map(() => true));
    }));
}

/** How many processes a scope holds, failing the test when its members cannot be read. */
function memberCount(
  world: ScopeWorld,
  of: { readonly launch: ScopeLaunch; readonly leader: number },
): number {
  const read = world.membership.members(
    { id: of.launch.scope, leader: of.leader },
    { processes: Number.MAX_SAFE_INTEGER },
  );
  if (read.kind !== "known") {
    throw new Error(`the scope's members could not be read: ${JSON.stringify(read)}`);
  }
  return read.value.pids.length;
}

function capTests(makeWorld: () => ScopeWorld): void {
  test("7. a program past the memory cap is ended by the host, and one under it runs on, where memory is held", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      if (!world.scopes.capabilities.enforcedCaps.includes("memoryMax")) {
        return;
      }
      const over = await world.start(prepared(world, "contract-over"), {
        kind: "holds",
        mebibytes: world.overMebibytes,
      });
      const under = await world.start(prepared(world, "contract-under"), {
        kind: "holds",
        mebibytes: world.underMebibytes,
      });
      expect([await world.isRunning(over.leader), await world.isRunning(under.leader)]).toEqual([
        false,
        true,
      ]);
      expect(world.overMebibytes * MEBIBYTE).toBeGreaterThan(Number(world.limits.memoryMax));
    }));

  test("7. a program forking past the tasks cap is refused its forks, and one under it gets them all", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      if (!world.scopes.capabilities.enforcedCaps.includes("tasksMax")) {
        return;
      }
      const cap = world.limits.tasksMax;
      const past = prepared(world, "contract-forks-past");
      const pastStarted = await world.start(past, { kind: "forks", count: cap * 2 });
      const within = prepared(world, "contract-forks-within");
      const withinStarted = await world.start(within, { kind: "forks", count: cap / 2 });
      expect(memberCount(world, { launch: past, leader: pastStarted.leader })).toBeLessThanOrEqual(cap);
      expect(memberCount(world, { launch: within, leader: withinStarted.leader })).toBe(cap / 2 + 1);
    }));
}

/** What an implementation can be held to: the cap cases need a scope that can end a program past its cap. */
interface SeatScopesContractOptions {
  readonly canHoldCaps: boolean;
}

/** Registers the contract's tests for one implementation; each test makes a fresh world with `makeWorld`. */
function seatScopesContract(
  name: string,
  makeWorld: () => ScopeWorld,
  options: SeatScopesContractOptions = { canHoldCaps: true },
): void {
  describe(`SeatScopes: ${name}`, () => {
    prepareTests(makeWorld);
    stopTests(makeWorld);
    survivorTests(makeWorld);
    strayTests(makeWorld);
    if (options.canHoldCaps) {
      capTests(makeWorld);
    }
  });
}

export type { Program, ScopeWorld, StartedProgram } from "./_seat-scopes-world.ts";
export { seatScopesContract };
