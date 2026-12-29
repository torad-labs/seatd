import { afterAll, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { type InboxAddressFiles, resolveInboxSocketPath } from "@seatd/client/daemon-address";
import { SEAT_NAME_MAX_BYTES } from "#kernel/seat-name.ts";
import { createInboxFolder, longestSeatNameIn } from "./inbox-folder.adapter.ts";
import { inboxNameMaxBytesOf, SHORT_TARGET_LINK } from "./inbox-short-folder.adapter.ts";

const OWNER_ONLY_DIRECTORY_MODE = 0o700;
const READABLE_DIRECTORY_MODE = 0o755;
const WORLD_WRITABLE_NON_STICKY_MODE = 0o777;
const STICKY_TMP_MODE = 0o1777;
const PERMISSION_BITS_MODULUS = 0o1000;
const LONG_ROOT_PADDING = 45;
const SHORT_ID_CHARS = 6;
const ROOT = `/tmp/seatd-short-inbox-${crypto.randomUUID()}`;
const QUIET = { data: (): void => undefined };
const LINUX_SOCKET_PATH_BYTES = 107;
const DARWIN_SOCKET_PATH_BYTES = 103;

const testAddressFiles: InboxAddressFiles = {
  entry: (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false }),
  canonical: realpathSync,
};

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

async function verifyConnected(socketPath: string): Promise<void> {
  const client = await Bun.connect({ unix: socketPath, socket: QUIET });
  client.end();
}

test("a long root keeps <root>/inbox as an 0700 directory, binds 0600 sockets in an 0700 short folder, and mirrors per-seat symlinks", async () => {
  const longRoot = freshRoot(`long-${"r".repeat(LONG_ROOT_PADDING)}`);
  const privateRuntime = `/tmp/si-rt-${crypto.randomUUID().slice(0, SHORT_ID_CHARS)}`;
  mkdirSync(privateRuntime, { mode: OWNER_ONLY_DIRECTORY_MODE });
  chmodSync(privateRuntime, OWNER_ONLY_DIRECTORY_MODE);
  const maxSeat = "s".repeat(SEAT_NAME_MAX_BYTES);
  const viaRuntime = createInboxFolder({
    root: longRoot,
    socketPathBytes: LINUX_SOCKET_PATH_BYTES,
    runtimeDir: privateRuntime,
    tmpDir: "/tmp",
  });
  try {
    expect(
      inboxNameMaxBytesOf({
        root: longRoot,
        socketPathBytes: LINUX_SOCKET_PATH_BYTES,
        runtimeDir: privateRuntime,
      }),
    ).toBe(SEAT_NAME_MAX_BYTES);
    expect(viaRuntime.prepare().ok).toBe(true);
    expect(
      lstatSync(`${longRoot}/inbox`).isDirectory() && !lstatSync(`${longRoot}/inbox`).isSymbolicLink(),
    ).toBe(true);
    expect(modeOf(`${longRoot}/inbox`)).toBe(OWNER_ONLY_DIRECTORY_MODE);
    expect(modeOf(viaRuntime.path)).toBe(OWNER_ONLY_DIRECTORY_MODE);
    const socketPath = viaRuntime.socketPathOf(maxSeat);
    expect(new TextEncoder().encode(socketPath).byteLength).toBeLessThanOrEqual(LINUX_SOCKET_PATH_BYTES);
    const server = Bun.listen({ unix: socketPath, socket: QUIET });
    try {
      expect(viaRuntime.seal(socketPath).ok && viaRuntime.link("renamed", maxSeat).ok).toBe(true);
      expect(lstatSync(`${longRoot}/inbox/${maxSeat}.sock`).isSymbolicLink()).toBe(true);
      expect(lstatSync(`${longRoot}/inbox/renamed.sock`).isSymbolicLink()).toBe(true);
      await verifyConnected(resolveInboxSocketPath({ root: longRoot, seat: maxSeat }, testAddressFiles));
      await verifyConnected(resolveInboxSocketPath({ root: longRoot, seat: "renamed" }, testAddressFiles));
    } finally {
      server.stop(true);
      viaRuntime.remove("renamed");
      viaRuntime.remove(maxSeat);
    }
    viaRuntime.release?.();
    expect(lstatSync(`${longRoot}/inbox/${SHORT_TARGET_LINK}`, { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(viaRuntime.path, { throwIfNoEntry: false })).toBeUndefined();
  } finally {
    rmSync(privateRuntime, { recursive: true, force: true });
  }
});

test("sticky tmp reuses 0700 mkdtemp folder, refuses symlink seal traps, and resolves direct sockets after abrupt rollback", async () => {
  const longRoot = freshRoot(`darwin-${"d".repeat(LONG_ROOT_PADDING)}`);
  const stickyParent = `/tmp/si-st-${crypto.randomUUID().slice(0, SHORT_ID_CHARS)}`;
  mkdirSync(stickyParent, { mode: STICKY_TMP_MODE });
  chmodSync(stickyParent, STICKY_TMP_MODE);
  const shortSeat = "open";
  const folder = createInboxFolder({
    root: longRoot,
    socketPathBytes: DARWIN_SOCKET_PATH_BYTES,
    tmpDir: stickyParent,
  });
  try {
    expect(folder.prepare().ok).toBe(true);
    const restarted = createInboxFolder({
      root: longRoot,
      socketPathBytes: DARWIN_SOCKET_PATH_BYTES,
      tmpDir: stickyParent,
    });
    expect(restarted.prepare().ok && restarted.path === folder.path).toBe(true);
    const socketPath = folder.socketPathOf(shortSeat);
    const server = Bun.listen({ unix: socketPath, socket: QUIET });
    try {
      expect(folder.seal(socketPath).ok).toBe(true);
      const trapDir = `${longRoot}/plain-dir`;
      mkdirSync(trapDir, { mode: READABLE_DIRECTORY_MODE });
      chmodSync(trapDir, READABLE_DIRECTORY_MODE);
      symlinkSync(trapDir, `${folder.path}/trap.sock`);
      expect(folder.seal(`${folder.path}/trap.sock`).ok).toBe(false);
      expect(modeOf(trapDir)).toBe(READABLE_DIRECTORY_MODE);
    } finally {
      server.stop(true);
      folder.remove("trap");
    }
    const directRollback = createInboxFolder({ root: longRoot });
    expect(directRollback.prepare().ok && directRollback.remove(shortSeat).ok).toBe(true);
    const directSock = directRollback.socketPathOf(shortSeat);
    const rollbackServer = Bun.listen({ unix: directSock, socket: QUIET });
    try {
      expect(directRollback.seal(directSock).ok).toBe(true);
      expect(resolveInboxSocketPath({ root: longRoot, seat: shortSeat }, testAddressFiles)).toBe(directSock);
      await verifyConnected(directSock);
    } finally {
      rollbackServer.stop(true);
      directRollback.remove(shortSeat);
      folder.release?.();
    }
  } finally {
    rmSync(stickyParent, { recursive: true, force: true });
  }
});

test("client and placement reject widened 0755 folders and non-sticky world-writable tmp parents", async () => {
  const longRoot = freshRoot(`guard-${"g".repeat(LONG_ROOT_PADDING)}`);
  const stickyParent = `/tmp/si-gd-${crypto.randomUUID().slice(0, SHORT_ID_CHARS)}`;
  mkdirSync(stickyParent, { mode: STICKY_TMP_MODE });
  chmodSync(stickyParent, STICKY_TMP_MODE);
  const maxSeat = "g".repeat(SEAT_NAME_MAX_BYTES);
  const folder = createInboxFolder({
    root: longRoot,
    socketPathBytes: DARWIN_SOCKET_PATH_BYTES,
    tmpDir: stickyParent,
  });
  try {
    expect(folder.prepare().ok).toBe(true);
    const socketPath = folder.socketPathOf(maxSeat);
    const server = Bun.listen({ unix: socketPath, socket: QUIET });
    try {
      expect(folder.seal(socketPath).ok).toBe(true);
      chmodSync(folder.path, READABLE_DIRECTORY_MODE);
      expect(() => resolveInboxSocketPath({ root: longRoot, seat: maxSeat }, testAddressFiles)).toThrow(
        "Unsafe inbox socket folder",
      );
      chmodSync(folder.path, OWNER_ONLY_DIRECTORY_MODE);
      chmodSync(`${longRoot}/inbox`, READABLE_DIRECTORY_MODE);
      expect(() => resolveInboxSocketPath({ root: longRoot, seat: maxSeat }, testAddressFiles)).toThrow(
        "Unsafe inbox socket folder",
      );
      chmodSync(`${longRoot}/inbox`, OWNER_ONLY_DIRECTORY_MODE);
      await verifyConnected(resolveInboxSocketPath({ root: longRoot, seat: maxSeat }, testAddressFiles));
    } finally {
      server.stop(true);
      folder.remove(maxSeat);
      folder.release?.();
    }
    const unsafeTmp = `${longRoot}/unsafe-tmp`;
    mkdirSync(unsafeTmp, { mode: WORLD_WRITABLE_NON_STICKY_MODE });
    chmodSync(unsafeTmp, WORLD_WRITABLE_NON_STICKY_MODE);
    const fallbackRoot = freshRoot(`fallback-${"f".repeat(LONG_ROOT_PADDING)}`);
    expect(
      inboxNameMaxBytesOf({
        root: fallbackRoot,
        socketPathBytes: DARWIN_SOCKET_PATH_BYTES,
        tmpDir: unsafeTmp,
      }),
    ).toBe(longestSeatNameIn(fallbackRoot, DARWIN_SOCKET_PATH_BYTES));
  } finally {
    rmSync(stickyParent, { recursive: true, force: true });
  }
});
