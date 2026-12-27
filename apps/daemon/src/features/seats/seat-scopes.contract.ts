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

function prepareTests(makeWorld: () => ScopeWorld, caps: "none" | "memory-and-tasks"): void {
  test("1, 8. scope ids are fresh across launches of the same or another seat; capabilities remain stable", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const before = structuredClone(world.scopes.capabilities);
      expect(before.enforcedCaps.length === 0).toBe(caps === "none");
      const ids = [
        prepared(world, "contract-a"),
        prepared(world, "contract-a"),
        prepared(world, "contract-b"),
      ].map((launch) => launch.scope);
      expect(ids.map((id) => parseScopeName(id).ok)).toEqual([true, true, true]);
      expect(new Set(ids).size).toBe(ids.length);
      await Promise.all(ids.map((id) => world.scopes.stop(id)));
      expect(world.scopes.capabilities).toEqual(before);
    }));
}

function stopTests(makeWorld: () => ScopeWorld): void {
  test("2–4. stop removes the leader and child of a running scope; unknown and repeated stops are gone", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const launch = prepared(world, "contract-stop");
      const started = await world.start(launch, { kind: "idle" });
      const never = parseScopeName("seatd-spawn-contract-never-00000000.scope");
      if (!never.ok) {
        throw new Error("the never-run scope's id is not a seat scope's");
      }
      expect(await world.scopes.stop(never.value)).toBe("gone");
      const key = { id: launch.scope, leader: started.leader };
      expect(world.membership.membership(key, started.leader)).toBe("inside");
      expect(world.membership.membership(key, started.child)).toBe("inside");
      expect(await world.scopes.stop(launch.scope)).toBe("stopped");
      expect([await world.isGone(started.leader), await world.isGone(started.child)]).toEqual([true, true]);
      expect(await world.scopes.stop(launch.scope)).toBe("gone");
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
  test("6, 12. a replacement adapter sees only this root's survivors and stops them; a failed scan is not an empty one", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      const ours = prepared(world, "contract-ours");
      const theirs = prepared(world, "contract-theirs", world.otherRoot);
      const [started] = await Promise.all([
        world.start(ours, { kind: "idle" }),
        world.start(theirs, { kind: "idle" }),
      ]);
      const again = world.again();
      for (const reader of [world.scopes, again]) {
        const live = await survivorsOf(reader);
        expect(live).toContain(ours.scope);
        expect(live).not.toContain(theirs.scope);
      }
      expect(await world.unanswerable.listSurvivors(MILLIS_PER_SECOND)).toEqual({ kind: "unknown" });
      expect(await again.stop(ours.scope)).toBe("stopped");
      expect([await world.isGone(started.leader), await world.isGone(started.child)]).toEqual([true, true]);
      expect(await survivorsOf(again)).not.toContain(ours.scope);
      expect(await survivorsOf(world.scopes)).not.toContain(ours.scope);
      expect(await survivorsOf(world.otherRoot)).toContain(theirs.scope);
      await world.otherRoot.stop(theirs.scope);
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
      expect(world.scopes.capabilities.enforcedCaps).toContain("memoryMax");
      const over = await world.start(prepared(world, "contract-over"), {
        kind: "holds",
        mebibytes: world.overMebibytes,
      });
      const under = await world.start(prepared(world, "contract-under"), {
        kind: "holds",
        mebibytes: world.underMebibytes,
      });
      // The host ends the one past the cap in its own time; the one under it is still running after that.
      expect([await world.isGone(over.leader), await world.isRunning(under.leader)]).toEqual([true, true]);
      expect(world.overMebibytes * MEBIBYTE).toBeGreaterThan(Number(world.limits.memoryMax));
    }));

  test("7. a program forking past the tasks cap is refused its forks, and one under it gets them all", () =>
    inWorld(makeWorld, async (world: ScopeWorld) => {
      expect(world.scopes.capabilities.enforcedCaps).toContain("tasksMax");
      const cap = world.limits.tasksMax;
      const past = prepared(world, "contract-forks-past");
      const pastStarted = await world.start(past, { kind: "forks", count: cap * 2 });
      const within = prepared(world, "contract-forks-within");
      const withinStarted = await world.start(within, { kind: "forks", count: cap / 2 });
      expect(memberCount(world, { launch: past, leader: pastStarted.leader })).toBeLessThanOrEqual(cap);
      expect(memberCount(world, { launch: within, leader: withinStarted.leader })).toBe(cap / 2 + 1);
    }));
}

/** Registers the contract's tests for one implementation; each test makes a fresh world with `makeWorld`. */
function seatScopesContract(
  name: string,
  makeWorld: () => ScopeWorld,
  caps: "none" | "memory-and-tasks",
): void {
  describe(`SeatScopes: ${name}`, () => {
    prepareTests(makeWorld, caps);
    stopTests(makeWorld);
    survivorTests(makeWorld);
    strayTests(makeWorld);
    if (caps === "memory-and-tasks") {
      capTests(makeWorld);
    }
  });
}

export type { Program, ScopeWorld, StartedProgram } from "./_seat-scopes-world.ts";
export { seatScopesContract };
