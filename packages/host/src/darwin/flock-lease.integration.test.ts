import { describe, expect, test } from "../_darwin-tests.ts";
import { inWorld } from "../_in-world.ts";
import { testsOn } from "../_platform-tests.ts";
import { leaseWorld } from "../posix/_lease-world.ts";
import { hasFileAt, IDLE_SOCKET_HANDLER, run } from "../posix/_socket-files.ts";
import { type LeaseWorld, refusalOf, released, socketLeaseContract } from "../socket-lease.contract.ts";
import { createFlockLease } from "./flock-lease.adapter.ts";

/*
 * macOS's lease over a lock file, against real processes, real lock files and real sockets. Each case is test.serial
 * for the reason the suite gives: a child holds this process's descriptors from its spawn to its exec.
 */

const lockFileWorld = (): LeaseWorld => leaseWorld({ platform: "darwin", prefixes: [] });

testsOn("darwin", () => {
  socketLeaseContract("macOS, over a lock file", lockFileWorld);
});

/** `sun_path` on macOS, 104 bytes with its NUL: the longest path that binds is 103 bytes. */
const DARWIN_LIMIT_BYTES = 103;

/** A path in the world's folder exactly `bytes` long, its base name padded to fit. */
async function pathOfBytes(world: LeaseWorld, bytes: number): Promise<string> {
  const folder = (await world.path("")).slice(0, -1);
  return `${folder}/${"p".repeat(bytes - folder.length - 1)}`;
}

describe("the lock-file lease: the path limit", () => {
  test.serial(
    "a socket path of 103 bytes is leased and binds; one of 104 is refused before anything is held",
    () =>
      inWorld(lockFileWorld, async (world) => {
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
    inWorld(lockFileWorld, async (world) => {
      const path = await world.path("kept");
      const lease = createFlockLease();
      const first = await lease.acquire(path);
      expect(first.ok, JSON.stringify(first)).toBe(true);
      expect(refusalOf(await lease.acquire(path))?.reason).toBe("held");
      await released(first);
      expect(await hasFileAt(`${path}.lock`)).toBe(true);
      const again = await lease.acquire(path);
      expect(again.ok, JSON.stringify(again)).toBe(true);
      await released(again);
    }),
  );

  test.serial("a folder that does not exist is unreadable, and nothing is made there", () =>
    inWorld(lockFileWorld, async (world) => {
      const missing = `${await world.path("gone")}/sock`;
      const refused = refusalOf(await createFlockLease().acquire(missing));
      expect(refused?.reason).toBe("unreadable");
      expect(await hasFileAt(`${missing}.lock`)).toBe(false);
    }),
  );
});

/** The names in a folder, sorted, to show what an acquire left there. */
async function namesIn(folder: string): Promise<string[]> {
  // ls(1), since Bun's glob lists no sockets.
  const listed = await new Response(Bun.spawn(["ls", "-A", "--", folder]).stdout).text();
  return listed.split("\n").filter((name) => name !== "");
}

describe("the lock-file lease: a root another program answers in", () => {
  for (const mode of ["755", "555"]) {
    test.serial(
      `with no lock file there, a folder at ${mode} is refused as livePeer and nothing is made in it`,
      () =>
        inWorld(lockFileWorld, async (world) => {
          const path = await world.path("other");
          const folder = path.slice(0, path.lastIndexOf("/"));
          const other = Bun.listen({ unix: path, socket: IDLE_SOCKET_HANDLER });
          const before = await namesIn(folder);
          expect(before).toContain("other");
          await run(["chmod", mode, folder]);
          try {
            const acquired = await createFlockLease().acquire(path);
            expect(refusalOf(acquired)?.reason, JSON.stringify(acquired)).toBe("livePeer");
            expect(await namesIn(folder)).toEqual(before);
          } finally {
            await run(["chmod", "755", folder]);
            other.stop(true);
          }
        }),
    );
  }

  test.serial("with a lock file there and free, the lease is taken and the path refuses it as before", () =>
    inWorld(lockFileWorld, async (world) => {
      const path = await world.path("marked");
      await released(await createFlockLease().acquire(path));
      const other = Bun.listen({ unix: path, socket: IDLE_SOCKET_HANDLER });
      try {
        expect(refusalOf(await createFlockLease().acquire(path))?.reason).toBe("livePeer");
        expect(await hasFileAt(`${path}.lock`)).toBe(true);
      } finally {
        other.stop(true);
      }
    }),
  );
});
