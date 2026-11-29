import { describe, expect, test } from "bun:test";
import { socketPathBytesOf } from "../host-platform.ts";
import { IDLE_SOCKET_HANDLER, isSocketAt, leaveStaleSocket, run, testFolder } from "./_socket-files.ts";
import { settleSocketPath, socketPathRefusal } from "./socket-settle.ts";

/*
 * What a lease does with its socket path once it holds the lease, on any platform that binds a path: a stale socket
 * this user owns is removed, and anything else there is a refusal that removes nothing. Each case is test.serial, as
 * the lease's are: the stale socket is left by a child.
 */

/** Runs `body` with a folder of its own, and removes the folder. */
async function inFolder(body: (path: (name: string) => Promise<string>) => Promise<void>): Promise<void> {
  const folder = testFolder("settle");
  try {
    await body(folder.path);
  } finally {
    await folder.remove();
  }
}

describe("the socket settle: what it removes", () => {
  test.serial("nothing at the path settles with nothing removed", () =>
    inFolder(async (path) => {
      expect(await settleSocketPath(await path("absent"))).toBeUndefined();
    }),
  );

  test.serial("a stale socket this user owns is removed, so the path binds again", () =>
    inFolder(async (path) => {
      const socket = await path("stale");
      await leaveStaleSocket(socket);
      expect(await settleSocketPath(socket)).toBeUndefined();
      expect(await isSocketAt(socket)).toBe(false);
      Bun.listen({ unix: socket, socket: IDLE_SOCKET_HANDLER }).stop();
    }),
  );

  test.serial("a stale socket where it cannot be removed is a refusal, not a throw, and stays", () =>
    inFolder(async (path) => {
      const socket = await path("locked");
      await leaveStaleSocket(socket);
      const folder = socket.slice(0, socket.lastIndexOf("/"));
      // Read and search, no write: the user owns the socket, the stat works, and the unlink cannot.
      await run(["chmod", "500", folder]);
      try {
        const refused = await settleSocketPath(socket);
        expect(refused?.reason).toBe("unreadable");
        expect(refused?.detail).toContain("cannot be removed");
        expect(await isSocketAt(socket)).toBe(true);
      } finally {
        await run(["chmod", "700", folder]);
      }
    }),
  );
});

describe("the socket settle: what it leaves alone", () => {
  test.serial("a live listener is a refusal, and is left alone", () =>
    inFolder(async (path) => {
      const socket = await path("live");
      const live = Bun.listen({ unix: socket, socket: IDLE_SOCKET_HANDLER });
      try {
        expect((await settleSocketPath(socket))?.reason).toBe("livePeer");
        expect(await isSocketAt(socket)).toBe(true);
      } finally {
        live.stop();
      }
    }),
  );

  test.serial("a regular file is a refusal, and is left alone", () =>
    inFolder(async (path) => {
      const plain = await path("plain");
      await Bun.write(plain, "somebody else's bytes");
      expect((await settleSocketPath(plain))?.reason).toBe("notASocket");
      expect(await Bun.file(plain).text()).toBe("somebody else's bytes");
    }),
  );

  test.serial("a path through a regular file is unreadable, and nothing is removed", () =>
    inFolder(async (path) => {
      const blocker = await path("blocker");
      await Bun.write(blocker, "x");
      // A path through a regular file stats as ENOTDIR, never ENOENT.
      expect((await settleSocketPath(`${blocker}/sock`))?.reason).toBe("unreadable");
      expect(await Bun.file(blocker).text()).toBe("x");
    }),
  );
});

describe("the socket path's length", () => {
  test("a path of the limit fits, and one byte more is refused with its length and the limit", () => {
    const limit = socketPathBytesOf("linux");
    const fits = `/${"x".repeat(limit - 1)}`;
    expect(socketPathRefusal(fits, limit)).toBeUndefined();
    const refused = socketPathRefusal(`${fits}y`, limit);
    expect(refused?.reason).toBe("tooLong");
    expect(refused?.detail).toContain(`is ${limit + 1} bytes, longer than the ${limit} this host binds`);
  });

  test("the length is counted in bytes, not characters", () => {
    const limit = socketPathBytesOf("darwin");
    // Each é is two bytes: the path is fewer characters than the limit, and more bytes.
    const path = `/${"é".repeat(Math.ceil(limit / 2))}`;
    expect(path.length).toBeLessThan(limit);
    expect(socketPathRefusal(path, limit)?.reason).toBe("tooLong");
  });
});
