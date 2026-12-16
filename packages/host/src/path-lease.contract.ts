import { describe, expect, test } from "./_seated-tests.ts";
import type { HeldPathLease, PathLease, PathLeaseRefused } from "./path-lease.port.ts";
import type { Result } from "./result.ts";

/*
 * What every PathLease promises (`path-lease.port.ts`), stated once and run against each implementation: Linux's
 * abstract name on Linux, macOS's lock file on a Mac. The world gives the suite paths of its own and other processes
 * that hold a lease.
 *
 * Each case is test.serial, for the reason the socket lease's suite gives (`socket-lease.contract.ts`): a child holds
 * a copy of this process's descriptors from its fork until its exec closes them.
 */

function reasonOf(acquired: Result<HeldPathLease, PathLeaseRefused>): PathLeaseRefused["reason"] | "taken" {
  if (acquired.ok) {
    return "taken";
  }
  return acquired.error.reason;
}

/** The lease `acquired` took, or a failure that says why it was refused. */
function heldOf(acquired: Result<HeldPathLease, PathLeaseRefused>): HeldPathLease {
  if (!acquired.ok) {
    throw new Error(`the lease was refused: ${acquired.error.detail}`);
  }
  return acquired.value;
}

/** Runs one test in a world of its own, and ends every process and file it made, however the test ends. */
async function inWorld(
  makeWorld: () => PathLeaseWorld,
  body: (world: PathLeaseWorld) => Promise<void>,
): Promise<void> {
  const world = makeWorld();
  try {
    await body(world);
  } finally {
    await world.end();
  }
}

function exclusionTests(makeWorld: () => PathLeaseWorld): void {
  test.serial("a lease begun is refused to a second holder in the same process, and to one in another", () =>
    inWorld(makeWorld, async (world) => {
      const path = await world.path("begun");
      const lease = world.lease();
      const held = heldOf(lease.begin(path));
      expect(reasonOf(lease.take(path))).toBe("held");
      expect(reasonOf(world.lease().take(path))).toBe("held");
      expect(await world.contender(path)).toBe("held");
      held.release();
    }),
  );

  test.serial("a lease given back is taken by another holder, and giving it back twice does nothing", () =>
    inWorld(makeWorld, async (world) => {
      const path = await world.path("released");
      const lease = world.lease();
      const first = heldOf(lease.begin(path));
      first.release();
      const second = heldOf(lease.take(path));
      // The first holder's second call must not give back what the second holder has.
      first.release();
      first.retire();
      expect(reasonOf(lease.take(path))).toBe("held");
      second.release();
    }),
  );

  test.serial("a holder killed outright leaves the lease to the next, and one that only hangs keeps it", () =>
    inWorld(makeWorld, async (world) => {
      const path = await world.path("killed");
      const holder = await world.holder(path);
      expect(reasonOf(world.lease().take(path))).toBe("held");
      // Stopped, it runs nothing and answers nobody, and it is still the holder.
      holder.hang();
      expect(reasonOf(world.lease().take(path))).toBe("held");
      await holder.kill();
      heldOf(world.lease().take(path)).release();
    }),
  );

  test.serial("a child the holder started, which outlives it, does not keep the lease", () =>
    inWorld(makeWorld, async (world) => {
      const path = await world.path("child");
      const holder = await world.holder(path, { hasChild: true });
      await holder.kill();
      expect(await holder.isChildAlive()).toBe(true);
      heldOf(world.lease().take(path)).release();
    }),
  );
}

function pathTests(makeWorld: () => PathLeaseWorld): void {
  test.serial("two paths do not exclude each other, and two links to one folder name one lease", () =>
    inWorld(makeWorld, async (world) => {
      const lease = world.lease();
      const path = await world.path("one");
      const first = heldOf(lease.begin(path));
      const second = heldOf(lease.begin(await world.path("other")));
      expect(reasonOf(lease.take(await world.linked("one")))).toBe("held");
      first.release();
      second.release();
    }),
  );

  test.serial("a retired lease is nobody's: the next holder is never told it is held", () =>
    inWorld(makeWorld, async (world) => {
      const path = await world.path("retired");
      const lease = world.lease();
      heldOf(lease.begin(path)).retire();
      const after = lease.take(path);
      expect(reasonOf(after)).not.toBe("held");
      if (after.ok) {
        after.value.release();
      }
      // Nothing of the lease is left beside the path, so the same path can be begun again.
      heldOf(lease.begin(path)).retire();
    }),
  );

  test.serial("a path whose parent is not there is refused as unreadable", () =>
    inWorld(makeWorld, async (world) => {
      const path = `${await world.path("missing")}/below`;
      expect(reasonOf(world.lease().begin(path))).toBe("unreadable");
    }),
  );
}

/** Another process that holds a lease, as the world started it. */
export interface PathLeaseHolder {
  /** Stops it where it is, as SIGSTOP does: it holds what it held and does nothing. */
  hang(): void;
  /** Ends it as SIGKILL does, with no chance to give anything back. */
  kill(): Promise<void>;
  /** Whether the child it started is still alive; false when it started none. */
  isChildAlive(): Promise<boolean>;
}

/** One test's host: its own folder of paths and the processes it started. */
export interface PathLeaseWorld {
  /** This process's lease. */
  lease(): PathLease;
  /** A path in a folder of this test's own whose base name is `name`; nothing sits there yet. */
  path(name: string): Promise<string>;
  /** The path of the same base name through another link to that folder. */
  linked(name: string): Promise<string>;
  /** Another process that has begun the lease on `path`, having first started a child of its own when asked to. */
  holder(path: string, options?: { readonly hasChild: boolean }): Promise<PathLeaseHolder>;
  /** What another process is answered when it takes the lease on `path`: `taken`, or why not. */
  contender(path: string): Promise<PathLeaseRefused["reason"] | "taken">;
  end(): Promise<void>;
}

/** Registers the suite under `subject` against the worlds `makeWorld` makes, one per test. */
export function pathLeaseContract(subject: string, makeWorld: () => PathLeaseWorld): void {
  describe(`PathLease: ${subject}`, () => {
    exclusionTests(makeWorld);
    pathTests(makeWorld);
  });
}
