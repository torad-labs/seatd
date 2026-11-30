import { realpathSync } from "node:fs";
import { describe, expect, test } from "../_linux-tests.ts";
import { testsOn } from "../_platform-tests.ts";
import { leaseWorld } from "../posix/_lease-world.ts";
import { IDLE_SOCKET_HANDLER, run } from "../posix/_socket-files.ts";
import type { Result } from "../result.ts";
import { type LeaseWorld, socketLeaseContract } from "../socket-lease.contract.ts";
import type { HeldLease, LeaseRefused } from "../socket-lease.port.ts";
import { createAbstractSocketLease } from "./abstract-socket-lease.adapter.ts";
import { codeOf } from "./proc-root.ts";

/*
 * Linux's lease over abstract names, against real processes and real sockets. Each case is test.serial for the
 * reason the suite gives: a child holds this process's descriptors from its fork to its exec. What the path holds is
 * the settle's, and its own test states it (posix/socket-settle.integration.test.ts).
 */

/** The names the daemon holds, in its order: the one every daemon before 10e takes, then seatd's own. */
const DAEMON_PREFIXES = ["torad-seatd-", "seatd-lease-"];
/** How long a connect to a lease name waits for the holder to close it before the peer counts as hanging. */
const CLOSE_WAIT_MS = 2000;

testsOn("linux", () => {
  socketLeaseContract("Linux, over abstract names", () =>
    leaseWorld({ platform: "linux", prefixes: DAEMON_PREFIXES }),
  );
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
function connectAndAwaitClose(name: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let isSettled = false;
    let peer: { terminate(): void } | undefined;
    const settle = (isClosedByHolder: boolean): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      clearTimeout(deadline);
      peer?.terminate();
      resolve(isClosedByHolder);
    };
    const fail = (error: unknown): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      clearTimeout(deadline);
      peer?.terminate();
      reject(error);
    };
    const deadline = setTimeout(() => settle(false), CLOSE_WAIT_MS);
    deadline.unref();
    void Bun.connect({
      unix: name,
      socket: {
        ...IDLE_SOCKET_HANDLER,
        close: () => settle(true),
        connectError: (_socket: unknown, error: Error) => fail(error),
      },
    }).then(
      (connected) => {
        peer = connected;
        if (isSettled) {
          connected.terminate();
        }
      },
      (error: unknown) => fail(error),
    );
  });
}

function refusalOf(acquired: Result<HeldLease, LeaseRefused>): LeaseRefused | undefined {
  if (acquired.ok) {
    return undefined;
  }
  return acquired.error;
}

async function released(acquired: Result<HeldLease, LeaseRefused>): Promise<void> {
  if (acquired.ok) {
    await acquired.value[Symbol.asyncDispose]();
  }
}

/** Runs `body` over a world of its own, as the suite does, and ends it. */
async function inWorld(body: (world: LeaseWorld) => Promise<void>): Promise<void> {
  const world = leaseWorld({ platform: "linux", prefixes: DAEMON_PREFIXES });
  try {
    await body(world);
  } finally {
    await world.end();
  }
}

/** What an acquire met while another daemon held one of the two names: its refusal, and which names were free. */
interface UnderOne {
  readonly reason: string | undefined;
  readonly isNamedInDetail: boolean;
  readonly free: readonly boolean[];
}

/** Holds one of the daemon's names as another daemon would, and acquires the lease beside it. */
async function acquiredUnderOne(world: LeaseWorld, which: "former" | "current"): Promise<UnderOne> {
  const path = await world.path(which);
  const names = daemonNamesFor(path);
  const other = Bun.listen({ unix: names[which], socket: IDLE_SOCKET_HANDLER });
  try {
    const refused = refusalOf(await world.lease().acquire(path));
    return {
      reason: refused?.reason,
      isNamedInDetail: refused?.detail.includes(`under @${names[which].slice(1)}`) ?? false,
      free: [isNameFree(names.former), isNameFree(names.current)],
    };
  } finally {
    other.stop();
  }
}

describe("abstract socket lease: the daemon's two names", () => {
  test.serial("a lease holds both names, drops any peer that connects to one, and gives both back", () =>
    inWorld(async (world) => {
      const path = await world.path("both");
      const names = daemonNamesFor(path);
      const held = await world.lease().acquire(path);
      expect(held.ok).toBe(true);
      expect([isNameFree(names.former), isNameFree(names.current)]).toEqual([false, false]);
      expect(await connectAndAwaitClose(names.former)).toBe(true);
      expect(await connectAndAwaitClose(names.current)).toBe(true);
      await released(held);
      expect([isNameFree(names.former), isNameFree(names.current)]).toEqual([true, true]);
    }),
  );

  test.serial(
    "a daemon before 10e, holding only the old name, keeps the lease, and the new one is not kept",
    () =>
      inWorld(async (world) => {
        const met = await acquiredUnderOne(world, "former");
        expect(met).toEqual({ reason: "held", isNamedInDetail: true, free: [false, true] });
      }),
  );

  test.serial(
    "a later daemon, holding only the new name, keeps the lease, and the old one is given back",
    () =>
      inWorld(async (world) => {
        const met = await acquiredUnderOne(world, "current");
        expect(met).toEqual({ reason: "held", isNamedInDetail: true, free: [true, false] });
      }),
  );

  test.serial("the holder's prefix names a lease apart from the daemon's on the same path", () =>
    inWorld(async (world) => {
      const path = await world.path("apart");
      const daemon = await world.lease().acquire(path);
      const holder = await createAbstractSocketLease({ prefixes: ["seatd-holder-lease-"] }).acquire(path);
      expect([daemon.ok, holder.ok]).toEqual([true, true]);
      await released(daemon);
      await released(holder);
    }),
  );
});

describe("abstract socket lease: the name a path gives", () => {
  test.serial("two symlink aliases of one folder take the same lease", () =>
    inWorld(async (world) => {
      const path = await world.path("alias");
      const link = `${path.slice(0, path.lastIndexOf("/"))}-link`;
      await run(["ln", "-s", path.slice(0, path.lastIndexOf("/")), link]);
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

  test.serial(
    "a parent that will not canonicalize is unreadable, since a weaker name would exclude nobody",
    () =>
      inWorld(async (world) => {
        const missing = refusalOf(await world.lease().acquire(`${await world.path("gone")}/sock`));
        expect(missing?.reason).toBe("unreadable");
        expect(missing?.detail).toContain("cannot be canonicalized");
      }),
  );
});
