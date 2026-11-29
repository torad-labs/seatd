import { describe, expect, test } from "../_darwin-tests.ts";
import { testsOn } from "../_platform-tests.ts";
import { socketPathBytesOf } from "../host-platform.ts";
import { leaseWorld } from "../posix/_lease-world.ts";
import { hasFileAt, IDLE_SOCKET_HANDLER, run } from "../posix/_socket-files.ts";
import type { Result } from "../result.ts";
import { type LeaseWorld, socketLeaseContract } from "../socket-lease.contract.ts";
import type { HeldLease, LeaseRefused } from "../socket-lease.port.ts";
import { createFlockLease } from "./flock-lease.adapter.ts";

/*
 * macOS's lease over a lock file, against real processes, real lock files and real sockets. Each case is test.serial
 * for the reason the suite gives: a child holds this process's descriptors from its spawn to its exec.
 */

testsOn("darwin", () => {
  socketLeaseContract("macOS, over a lock file", () => leaseWorld({ platform: "darwin", prefixes: [] }));
});

/** `sun_path` on macOS, 104 bytes with its NUL: the longest path that binds is 103 bytes. */
const DARWIN_LIMIT_BYTES = 103;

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
  const world = leaseWorld({ platform: "darwin", prefixes: [] });
  try {
    await body(world);
  } finally {
    await world.end();
  }
}

/** A path in the world's folder exactly `bytes` long, its base name padded to fit. */
async function pathOfBytes(world: LeaseWorld, bytes: number): Promise<string> {
  const folder = (await world.path("")).slice(0, -1);
  return `${folder}/${"p".repeat(bytes - folder.length - 1)}`;
}

describe("the lock-file lease: the path limit", () => {
  test.serial(
    "a socket path of 103 bytes is leased and binds; one of 104 is refused before anything is held",
    () =>
      inWorld(async (world) => {
        expect(socketPathBytesOf("darwin")).toBe(DARWIN_LIMIT_BYTES);
        const fits = await pathOfBytes(world, DARWIN_LIMIT_BYTES);
        expect(new TextEncoder().encode(fits).byteLength).toBe(DARWIN_LIMIT_BYTES);
        const held = await createFlockLease().acquire(fits);
        expect(held.ok, JSON.stringify(held)).toBe(true);
        const listener = Bun.listen({ unix: fits, socket: IDLE_SOCKET_HANDLER });
        listener.stop(true);
        await released(held);
        const past = await pathOfBytes(world, DARWIN_LIMIT_BYTES + 1);
        const refused = refusalOf(await createFlockLease().acquire(past));
        expect(refused?.reason).toBe("tooLong");
        expect(await hasFileAt(`${past}.lock`)).toBe(false);
      }),
  );
});

describe("the lock-file lease: the lock file", () => {
  test.serial("the lock file stays when the lease is given back, and the lease is free again", () =>
    inWorld(async (world) => {
      const path = await world.path("kept");
      const lease = createFlockLease();
      await released(await lease.acquire(path));
      expect(await hasFileAt(`${path}.lock`)).toBe(true);
      const again = await lease.acquire(path);
      expect(again.ok, JSON.stringify(again)).toBe(true);
      await released(again);
    }),
  );

  test.serial("a second acquire in the same process is refused while the first holds the lease", () =>
    inWorld(async (world) => {
      const path = await world.path("twice");
      const lease = createFlockLease();
      const first = await lease.acquire(path);
      expect(refusalOf(await lease.acquire(path))?.reason).toBe("held");
      await released(first);
    }),
  );

  test.serial("two symlink aliases of one folder take the same lease", () =>
    inWorld(async (world) => {
      const path = await world.path("alias");
      const folder = path.slice(0, path.lastIndexOf("/"));
      const link = `${folder}-link`;
      await run(["ln", "-s", folder, link]);
      try {
        const held = await createFlockLease().acquire(path);
        expect(held.ok).toBe(true);
        expect(refusalOf(await createFlockLease().acquire(`${link}/alias`))?.reason).toBe("held");
        await released(held);
      } finally {
        await run(["rm", "-f", link]);
      }
    }),
  );

  test.serial("a folder that does not exist is unreadable, and nothing is made there", () =>
    inWorld(async (world) => {
      const missing = `${await world.path("gone")}/sock`;
      const refused = refusalOf(await createFlockLease().acquire(missing));
      expect(refused?.reason).toBe("unreadable");
      expect(await hasFileAt(`${missing}.lock`)).toBe(false);
    }),
  );
});
