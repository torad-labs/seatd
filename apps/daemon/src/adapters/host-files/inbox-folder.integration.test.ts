import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createInboxFolder, longestSeatNameIn } from "./inbox-folder.adapter.ts";

const OWNER_ONLY_DIRECTORY_MODE = 0o700;
const READABLE_DIRECTORY_MODE = 0o755;
const OWNER_ONLY_SOCKET_MODE = 0o600;
/** A socket no one may write to, so connecting to it is refused with EACCES while it listens. */
const NO_PERMISSION_MODE = 0o000;
const PERMISSION_BITS_MODULUS = 0o1000;
/** A folder of this run's own, directly under /tmp: a parent shared by every run may be another user's. */
const ROOT = `/tmp/seatd-inbox-folder-${crypto.randomUUID()}`;
const QUIET = { data: (): void => undefined };
/** The longest socket path each platform binds: sun_path less its NUL. */
const LINUX_SOCKET_PATH_BYTES = 107;
const DARWIN_SOCKET_PATH_BYTES = 103;
/** What each leaves a seat's name under the fleet's default root on that platform. */
const LINUX_LONGEST_NAME_BYTES = 64;
const DARWIN_LONGEST_NAME_BYTES = 59;

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

function modeOf(path: string): number {
  return statSync(path).mode % PERMISSION_BITS_MODULUS;
}

function freshRoot(name: string): string {
  const root = `${ROOT}/${name}`;
  mkdirSync(root, { recursive: true });
  return root;
}

describe("the longest seat name whose inbox socket fits", () => {
  test("is what the socket path limit leaves after the root's inbox folder and .sock", () => {
    const linuxRoot = "/home/tester/.local/state/seatd";
    const darwinRoot = "/Users/tester/.local/state/seatd";
    expect(longestSeatNameIn(linuxRoot, LINUX_SOCKET_PATH_BYTES)).toBe(LINUX_LONGEST_NAME_BYTES);
    expect(longestSeatNameIn(darwinRoot, DARWIN_SOCKET_PATH_BYTES)).toBe(DARWIN_LONGEST_NAME_BYTES);
    const folder = createInboxFolder({ root: darwinRoot });
    const longest = "x".repeat(DARWIN_LONGEST_NAME_BYTES);
    expect(new TextEncoder().encode(folder.socketPathOf(longest)).byteLength).toBe(DARWIN_SOCKET_PATH_BYTES);
  });
});

describe("the inbox folder on disk", () => {
  test("prepare makes the folder 0700, and tightens one that was 0755", () => {
    const created = createInboxFolder({ root: freshRoot("new") });
    expect(created.prepare().ok).toBe(true);
    expect(modeOf(created.path)).toBe(OWNER_ONLY_DIRECTORY_MODE);

    chmodSync(created.path, READABLE_DIRECTORY_MODE);
    expect(modeOf(created.path)).toBe(READABLE_DIRECTORY_MODE);
    expect(created.prepare().ok).toBe(true);
    expect(modeOf(created.path)).toBe(OWNER_ONLY_DIRECTORY_MODE);
  });

  test("an alias reaches its sealed socket and both can be removed without deleting unrelated files", async () => {
    const folder = createInboxFolder({ root: freshRoot("link") });
    expect(folder.prepare().ok).toBe(true);
    const socketPath = folder.socketPathOf("builder-a");
    let reached = false;
    const server = Bun.listen({
      unix: socketPath,
      socket: {
        open(socket: { end(): void }): void {
          reached = true;
          socket.end();
        },
        data: (): void => undefined,
      },
    });
    try {
      expect(folder.seal(socketPath).ok).toBe(true);
      expect(modeOf(socketPath)).toBe(OWNER_ONLY_SOCKET_MODE);
      expect(folder.link("alias", "builder-a").ok).toBe(true);
      expect(lstatSync(`${folder.path}/alias.sock`).isSymbolicLink()).toBe(true);
      await Bun.connect({ unix: `${folder.path}/alias.sock`, socket: QUIET });
      expect(reached).toBe(true);

      writeFileSync(`${folder.path}/readme.txt`, "not an entry");
      const listed = folder.entries();
      expect(listed.ok && [...listed.value].sort()).toEqual(["alias", "builder-a"]);

      writeFileSync(`${folder.path}/note.sock`, "not a socket");
      expect(folder.remove("note").ok).toBe(true);
      expect(statSync(`${folder.path}/note.sock`).isFile()).toBe(true);
      expect(folder.remove("builder-a").ok).toBe(true);
      expect(folder.remove("alias").ok).toBe(true);
      expect(folder.remove("builder-a").ok).toBe(true);
      expect(() => lstatSync(socketPath)).toThrow();
      expect(() => lstatSync(`${folder.path}/alias.sock`)).toThrow();
    } finally {
      server.stop(true);
    }
  });
});

describe("probing for a stale socket", () => {
  test("a listening socket stays alive even when access is denied; missing and stopped sockets do not", async () => {
    const folder = createInboxFolder({ root: freshRoot("probe") });
    expect(folder.prepare().ok).toBe(true);
    const socketPath = folder.socketPathOf("builder-a");
    expect(await folder.isSocketAlive?.(socketPath)).toBe(false);
    const server = Bun.listen({ unix: socketPath, socket: QUIET });
    try {
      expect(await folder.isSocketAlive?.(socketPath)).toBe(true);
      chmodSync(socketPath, NO_PERMISSION_MODE);
      expect(await folder.isSocketAlive?.(socketPath)).toBe(true);
    } finally {
      chmodSync(socketPath, OWNER_ONLY_SOCKET_MODE);
      server.stop(true);
    }
    expect(await folder.isSocketAlive?.(socketPath)).toBe(false);
  });
});
