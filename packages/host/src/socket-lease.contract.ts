import { describe, expect, test } from "bun:test";
import { inWorld } from "./_in-world.ts";
import { run } from "./posix/_socket-files.ts";
import type { Result } from "./result.ts";
import type { HeldLease, LeaseRefused, SocketLease } from "./socket-lease.port.ts";

/*
 * What every SocketLease promises, stated once and run against each implementation: Linux's abstract names on Linux,
 * macOS's lock file on a Mac. The world gives the suite paths of its own, other processes that hold a lease, and files
 * left at a path.
 *
 * Each case is test.serial: a real world spawns children, and a child holds a copy of this process's descriptors from
 * its fork until its exec closes them, which holds a lease name a concurrent case has just given back.
 */

function exclusionTests(makeWorld: () => LeaseWorld): void {
  test.serial("a competitor acquires only after the holder dies, even while its child is alive", () =>
    inWorld(makeWorld, async (world) => {
      const path = await world.path("held");
      const holder = await world.holder(path, { hasChild: true });
      const lease = world.lease();
      expect(refusalOf(await lease.acquire(path))?.reason).toBe("held");
      await holder.kill();
      expect(await holder.isChildAlive()).toBe(true);
      const acquired = await lease.acquire(path);
      expect(acquired.ok, JSON.stringify(acquired)).toBe(true);
      await released(acquired);
    }),
  );

  test.serial("two different paths do not exclude each other, and a lease given back is free again", () =>
    inWorld(makeWorld, async (world) => {
      const lease = world.lease();
      const first = await lease.acquire(await world.path("first"));
      const second = await lease.acquire(await world.path("second"));
      expect([first.ok, second.ok]).toEqual([true, true]);
      await released(first);
      await released(second);
      const again = await lease.acquire(await world.path("first"));
      expect(again.ok, JSON.stringify(again)).toBe(true);
      await released(again);
    }),
  );
}

function pathTests(makeWorld: () => LeaseWorld): void {
  test.serial("a live listener survives refusal; the next lease clears a stale socket at the same path", () =>
    inWorld(makeWorld, async (world) => {
      const path = await world.path("live");
      const stopListening = await world.leave(path, "listening");
      const lease = world.lease();
      expect(refusalOf(await lease.acquire(path))?.reason).toBe("livePeer");
      expect(await world.hasFileAt(path)).toBe(true);
      stopListening();
      const vacant = await lease.acquire(path);
      expect(vacant.ok, JSON.stringify(vacant)).toBe(true);
      await released(vacant);
      await world.leave(path, "stale");
      expect(await world.hasFileAt(path)).toBe(true);
      const acquired = await lease.acquire(path);
      expect(acquired.ok, JSON.stringify(acquired)).toBe(true);
      expect(await world.hasFileAt(path)).toBe(false);
      await released(acquired);
    }),
  );

  test.serial("two symlink aliases of one folder take the same lease", () =>
    inWorld(makeWorld, async (world) => {
      const path = await world.path("alias");
      const folder = path.slice(0, path.lastIndexOf("/"));
      const link = `${folder}-link`;
      await run(["ln", "-s", folder, link]);
      try {
        const held = await world.lease().acquire(path);
        expect(held.ok).toBe(true);
        expect(refusalOf(await world.lease().acquire(`${link}/alias`))?.reason).toBe("held");
        await released(held);
      } finally {
        await run(["rm", "-f", link]);
      }
    }),
  );

  test.serial("a path longer than the host binds is refused before anything is held, naming the limit", () =>
    inWorld(makeWorld, async (world) => {
      const path = await world.path("x".repeat(world.limitBytes));
      const refused = refusalOf(await world.lease().acquire(path));
      expect(refused?.reason).toBe("tooLong");
      expect(refused?.detail).toContain(String(world.limitBytes));
      expect(await world.hasFileAt(path)).toBe(false);
    }),
  );
}

/** Why the lease was refused; none when it was taken. */
export function refusalOf(acquired: Result<HeldLease, LeaseRefused>): LeaseRefused | undefined {
  if (acquired.ok) {
    return undefined;
  }
  return acquired.error;
}

/** Gives back a lease that was taken. */
export async function released(acquired: Result<HeldLease, LeaseRefused>): Promise<void> {
  if (acquired.ok) {
    await acquired.value[Symbol.asyncDispose]();
  }
}

/** Another process that holds a lease, as the world started it. */
export interface LeaseHolder {
  /** Ends it as SIGKILL does, with no chance to give anything back. */
  kill(): Promise<void>;
  /** Whether the child it started is still alive; false when it started none. */
  isChildAlive(): Promise<boolean>;
}

/** One test's host: its own folder of paths, the processes it started and the files it left. */
export interface LeaseWorld {
  /** The longest socket path this host binds, in bytes. */
  readonly limitBytes: number;
  /** This process's lease. */
  lease(): SocketLease;
  /** A path in a folder of this test's own whose base name is `name`; nothing sits there yet. */
  path(name: string): Promise<string>;
  /** Another process holding the lease on `path`, which has first started a child of its own when asked to. */
  holder(path: string, options: { readonly hasChild: boolean }): Promise<LeaseHolder>;
  /** Leaves a socket at the path: one a listener answers on, or one whose listener died. Answers how to stop it. */
  leave(path: string, file: "listening" | "stale"): Promise<() => void>;
  hasFileAt(path: string): Promise<boolean>;
  end(): Promise<void>;
}

/** Registers the suite under `subject` against the worlds `makeWorld` makes, one per test. */
export function socketLeaseContract(subject: string, makeWorld: () => LeaseWorld): void {
  describe(`SocketLease: ${subject}`, () => {
    exclusionTests(makeWorld);
    pathTests(makeWorld);
  });
}
