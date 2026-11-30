import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const OWNER_PERMISSIONS_RANGE = 0o100;
const PERMISSIONS_RANGE = 0o1000;
const WRITE_DIGIT = /[2367]/u;
const OCTAL = 8;
const MAX_KEY_FILE_BYTES = 4096;
const MAX_TOKEN_CHARS = 256;

function peerOwnerUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("peer inbox requires a Unix uid");
  }
  return uid;
}

function ensurePeerFolder(path: string, options: { readonly isRegistry: boolean }): void {
  mkdirSync(path, { mode: PRIVATE_FOLDER, recursive: options.isRegistry });
}

function hasControlledMode(mode: number, isRegistry: boolean): boolean {
  const others = mode % OWNER_PERMISSIONS_RANGE;
  if (isRegistry) {
    return !WRITE_DIGIT.test(others.toString(OCTAL));
  }
  return others === 0;
}

function openCheckedFolder(path: string, isRegistry: boolean): void {
  const fd = openSync(path, constants.O_RDONLY + constants.O_DIRECTORY + constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    const uid = peerOwnerUid();
    if (!stat.isDirectory() || stat.uid !== uid || !hasControlledMode(stat.mode, isRegistry)) {
      throw new Error("peer directory is not owner-controlled");
    }
    if (!isRegistry && stat.mode % PERMISSIONS_RANGE !== PRIVATE_FOLDER) {
      fchmodSync(fd, PRIVATE_FOLDER);
    }
  } finally {
    closeSync(fd);
  }
}

function preparePeerFolder(path: string, options: { readonly isRegistry: boolean }): void {
  try {
    ensurePeerFolder(path, options);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
  }
  openCheckedFolder(path, options.isRegistry);
}

function sealPeerSocket(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isSocket() || stat.uid !== peerOwnerUid()) {
    throw new Error("peer inbox did not bind an owned socket");
  }
  chmodSync(path, PRIVATE_FILE);
}

const SOCKET_CHECK_ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);
const UNLINK_ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);
const KEY_READ_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "EISDIR",
  "EACCES",
  "EPERM",
  "ENXIO",
]);
const REGISTRY_READ_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
]);

function hasErrnoCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" && codes.has(error.code);
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isPrivatePeerSocket(path: string, parent: string): boolean {
  try {
    const folder = lstatSync(parent);
    const socket = lstatSync(path);
    const uid = peerOwnerUid();
    return (
      folder.isDirectory() &&
      socket.isSocket() &&
      folder.uid === uid &&
      socket.uid === uid &&
      hasControlledMode(folder.mode, false) &&
      hasControlledMode(socket.mode, false)
    );
  } catch (error: unknown) {
    if (hasErrnoCode(error, SOCKET_CHECK_ABSENT_CODES)) {
      return false;
    }
    throw error;
  }
}

/** The binding to recheck after a connection probe yields. Never follows a socket-path symlink. */
function ownedPeerSocketIdentity(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) {
    return undefined;
  }
  if (!stat.isSocket() || stat.uid !== peerOwnerUid()) {
    throw new Error("peer path is not an owned socket");
  }
  return `${stat.dev}:${stat.ino}`;
}

function reapStalePeerPaths(
  path: string,
  options: { readonly keyPath: string; readonly identity: string },
): void {
  if (ownedPeerSocketIdentity(path) !== options.identity) {
    throw new Error("peer socket changed while checking its liveness");
  }
  reapStalePeerKey(options.keyPath);
  unlinkPeerFile(path);
}

function reapStalePeerKey(path: string): void {
  const key = lstatSync(path, { throwIfNoEntry: false });
  if (key !== undefined) {
    if (!key.isFile() || key.uid !== peerOwnerUid() || !hasControlledMode(key.mode, false)) {
      throw new Error("stale peer key path is not a private owned file");
    }
    unlinkPeerFile(path);
  }
}

function peerPathExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function unlinkPeerFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
}

/** Removes the file at `path` when there is one; one gone already, or that cannot be removed, is left as it is. */
function removeFileIfThereSync(path: string | undefined): void {
  if (path === undefined) {
    return;
  }
  try {
    unlinkPeerFile(path);
  } catch (error: unknown) {
    if (hasErrnoCode(error, UNLINK_ABSENT_CODES)) {
      return;
    }
    process.stderr.write(`seatd-pipe: failed to remove ${path}: ${describeError(error)}\n`);
  }
}

/** Called after binding the socket, so any private key still at this path is from a previous binding. */
function writePeerKey(path: string, token: string): void {
  reapStalePeerKey(path);
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = constants;
  const fd = openSync(path, O_WRONLY + O_CREAT + O_EXCL + O_NOFOLLOW, PRIVATE_FILE);
  try {
    fchmodSync(fd, PRIVATE_FILE);
    writeFileSync(fd, JSON.stringify({ peerToken: token }));
  } catch (error) {
    unlinkPeerFile(path);
    throw error;
  } finally {
    closeSync(fd);
  }
}

function readPeerKey(path: string): string | undefined {
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
    const fd = openSync(path, O_RDONLY + O_NOFOLLOW + O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.uid !== peerOwnerUid() ||
        !hasControlledMode(stat.mode, false) ||
        stat.size > MAX_KEY_FILE_BYTES
      ) {
        return undefined;
      }
      const bytes = new Uint8Array(MAX_KEY_FILE_BYTES + 1);
      const length = readSync(fd, bytes, 0, bytes.length, 0);
      if (length > MAX_KEY_FILE_BYTES) {
        return undefined;
      }
      const key: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
      if (
        typeof key === "object" &&
        key !== null &&
        "peerToken" in key &&
        typeof key.peerToken === "string" &&
        key.peerToken.trim().length > 0 &&
        key.peerToken.length <= MAX_TOKEN_CHARS
      ) {
        return key.peerToken;
      }
      return undefined;
    } finally {
      closeSync(fd);
    }
  } catch (error: unknown) {
    if (error instanceof SyntaxError || hasErrnoCode(error, KEY_READ_UNAVAILABLE_CODES)) {
      return undefined;
    }
    throw error;
  }
}

function findPeerKey(sessionsDir: string, suffix: string): string | undefined {
  try {
    for (const file of readdirSync(sessionsDir)) {
      if (file.endsWith(suffix)) {
        const token = readPeerKey(`${sessionsDir}/${file}`);
        if (token !== undefined) {
          return token;
        }
      }
    }
  } catch (error: unknown) {
    if (hasErrnoCode(error, REGISTRY_READ_UNAVAILABLE_CODES)) {
      return undefined;
    }
    throw error;
  }
  return undefined;
}

export {
  findPeerKey,
  isPrivatePeerSocket,
  ownedPeerSocketIdentity,
  peerOwnerUid,
  peerPathExists,
  preparePeerFolder,
  reapStalePeerPaths,
  removeFileIfThereSync,
  sealPeerSocket,
  unlinkPeerFile,
  writePeerKey,
};
