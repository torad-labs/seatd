import { describe, expect, test } from "bun:test";
import { socketPathBytesOf } from "../host-platform.ts";
import { isSocketAt, leaveStaleSocket, run, testFolder } from "./_socket-files.ts";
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
  test.serial("a regular file survives both a direct refusal and an unreadable path through it", () =>
    inFolder(async (path) => {
      const plain = await path("plain");
      await Bun.write(plain, "somebody else's bytes");
      expect((await settleSocketPath(plain))?.reason).toBe("notASocket");
      expect(await Bun.file(plain).text()).toBe("somebody else's bytes");
      // A path through a regular file stats as ENOTDIR, never ENOENT.
      expect((await settleSocketPath(`${plain}/sock`))?.reason).toBe("unreadable");
      expect(await Bun.file(plain).text()).toBe("somebody else's bytes");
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
