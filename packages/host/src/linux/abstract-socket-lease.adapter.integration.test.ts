import { realpathSync } from "node:fs";
import { inWorld } from "../_in-world.ts";
import { describe, expect, test } from "../_linux-tests.ts";
import { testsOn } from "../_platform-tests.ts";
import { leaseWorld } from "../posix/_lease-world.ts";
import { IDLE_SOCKET_HANDLER } from "../posix/_socket-files.ts";
import { type LeaseWorld, refusalOf, released, socketLeaseContract } from "../socket-lease.contract.ts";
import { codeOf } from "../thrown-error.ts";
import { createAbstractSocketLease } from "./abstract-socket-lease.adapter.ts";

/*
 * Linux's lease over abstract names, against real processes and real sockets. Each case is test.serial for the
 * reason the suite gives: a child holds this process's descriptors from its fork to its exec. What the path holds is
 * the settle's, and its own test states it (posix/socket-settle.integration.test.ts).
 */

/** The names the daemon holds, in its order: the one every daemon before 10e takes, then seatd's own. */
const DAEMON_PREFIXES = ["torad-seatd-", "seatd-lease-"];
/** How long a connect to a lease name waits for the holder to close it before the peer counts as hanging. */
const CLOSE_WAIT_MS = 2000;

const abstractNameWorld = (): LeaseWorld => leaseWorld({ platform: "linux", prefixes: DAEMON_PREFIXES });

testsOn("linux", () => {
  socketLeaseContract("Linux, over abstract names", abstractNameWorld);
});

/** The names a daemon's lease for `path` holds, recomputed the adapter's way, NUL first. */
function daemonNamesFor(path: string): { readonly former: string; readonly current: string } {
  const separator = path.lastIndexOf("/");
  const canonicalParent = realpathSync(path.slice(0, separator));
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${canonicalParent}/${path.slice(separator + 1)}`);
  const digest = hasher.digest("hex");
  return { former: `\0torad-seatd-${digest}`, current: `\0seatd-lease-${digest}` };
}

function isNameFree(name: string): boolean {
  try {
    Bun.listen({ unix: name, socket: IDLE_SOCKET_HANDLER }).stop();
    return true;
  } catch (error) {
    if (codeOf(error) === "EADDRINUSE") {
      return false;
    }
    throw error;
  }
}

/** Connects and waits: true when the far end closes the peer, false if it is left hanging. */
async function connectAndAwaitClose(name: string): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const peer = await Bun.connect({
    unix: name,
    socket: { ...IDLE_SOCKET_HANDLER, close: () => resolve(true) },
  });
  const deadline = setTimeout(() => resolve(false), CLOSE_WAIT_MS);
  try {
    return await promise;
  } finally {
    clearTimeout(deadline);
    peer.terminate();
  }
}

describe("abstract socket lease: the daemon's two names", () => {
  test.serial("neither daemon name can be taken alone; the holder's name stays independent", () =>
    inWorld(abstractNameWorld, async (world) => {
      const path = await world.path("both");
      const names = daemonNamesFor(path);
      const lease = world.lease();
      const free = (): boolean[] => [isNameFree(names.former), isNameFree(names.current)];
      const conflict = async (name: string): Promise<void> => {
        const refused = refusalOf(await lease.acquire(path));
        expect(refused?.reason).toBe("held");
        expect(refused?.detail).toContain(`under @${name.slice(1)}`);
      };

      const former = Bun.listen({ unix: names.former, socket: IDLE_SOCKET_HANDLER });
      try {
        await conflict(names.former);
        expect(free()).toEqual([false, true]);
      } finally {
        former.stop();
      }
      const current = Bun.listen({ unix: names.current, socket: IDLE_SOCKET_HANDLER });
      try {
        await conflict(names.current);
        expect(free()).toEqual([true, false]);
      } finally {
        current.stop();
      }

      const held = await lease.acquire(path);
      expect(held.ok).toBe(true);
      expect(free()).toEqual([false, false]);
      const holder = await createAbstractSocketLease({ prefixes: ["seatd-holder-lease-"] }).acquire(path);
      expect(holder.ok).toBe(true);
      expect(await connectAndAwaitClose(names.former)).toBe(true);
      expect(await connectAndAwaitClose(names.current)).toBe(true);
      await released(held);
      expect(free()).toEqual([true, true]);
      await released(holder);
    }),
  );
});

describe("abstract socket lease: the name a path gives", () => {
  test.serial(
    "a parent that will not canonicalize is unreadable, since a weaker name would exclude nobody",
    () =>
      inWorld(abstractNameWorld, async (world) => {
        const missing = refusalOf(await world.lease().acquire(`${await world.path("gone")}/sock`));
        expect(missing?.reason).toBe("unreadable");
        expect(missing?.detail).toContain("cannot be canonicalized");
      }),
  );
});
