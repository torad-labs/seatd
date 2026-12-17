import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type { ProcessSignals } from "@seatd/host/process-signals.port";

const PRIVATE_FILE = 0o600;
const OWNER_PERMISSIONS_RANGE = 0o100;
const WRITE_DIGIT = /[2367]/u;
const PID_PREFIX = /^[1-9]\d*$/u;
const OCTAL = 8;
const DECIMAL = 10;
const MAX_KEY_FILE_BYTES = 4096;
const MAX_TOKEN_CHARS = 256;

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

interface PeerKeyMatch {
  readonly isLivePid: boolean;
  readonly token: string;
}

function readPeerOwnerUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("peer inbox requires a Unix uid");
  }
  return uid;
}

function hasControlledMode(mode: number, isRegistry: boolean): boolean {
  const others = mode % OWNER_PERMISSIONS_RANGE;
  if (isRegistry) {
    return !WRITE_DIGIT.test(others.toString(OCTAL));
  }
  return others === 0;
}

function hasErrnoCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" && codes.has(error.code);
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function unlinkPeerPath(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
}

function removePeerPathIfThere(path: string | undefined): void {
  if (path === undefined) {
    return;
  }
  try {
    unlinkPeerPath(path);
  } catch (error: unknown) {
    if (hasErrnoCode(error, UNLINK_ABSENT_CODES)) {
      return;
    }
    process.stderr.write(`seatd-pipe: failed to remove ${path}: ${describeError(error)}\n`);
  }
}

function hasPrivateOwnedKey(path: string): boolean {
  const key = lstatSync(path, { throwIfNoEntry: false });
  if (key === undefined) {
    return false;
  }
  if (!key.isFile() || key.uid !== readPeerOwnerUid() || !hasControlledMode(key.mode, false)) {
    throw new Error("stale peer key path is not a private owned file");
  }
  return true;
}

function reapStalePeerKey(path: string): void {
  if (hasPrivateOwnedKey(path)) {
    unlinkPeerPath(path);
  }
}

function writeAllKeyBytes(fd: number, bytes: Uint8Array, temporary: string): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) {
      throw new Error(`short zero-byte write to ${temporary}`);
    }
    offset += written;
  }
}

function writeAtomicPeerKey(path: string, token: string): void {
  hasPrivateOwnedKey(path);
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  const bytes = new TextEncoder().encode(JSON.stringify({ peerToken: token }));
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = constants;
  const fd = openSync(temporary, O_WRONLY + O_CREAT + O_EXCL + O_NOFOLLOW, PRIVATE_FILE);
  let hasRenamed = false;
  try {
    try {
      fchmodSync(fd, PRIVATE_FILE);
      writeAllKeyBytes(fd, bytes, temporary);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
    hasRenamed = true;
  } finally {
    if (!hasRenamed) {
      removePeerPathIfThere(temporary);
    }
  }
}

function readPeerKey(path: string): string | undefined {
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
    const fd = openSync(path, O_RDONLY + O_NOFOLLOW + O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      const isValid =
        stat.isFile() &&
        stat.uid === readPeerOwnerUid() &&
        hasControlledMode(stat.mode, false) &&
        stat.size <= MAX_KEY_FILE_BYTES;
      if (!isValid) {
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

const MAX_POSIX_PID = 2_147_483_647;

function keyPidOf(file: string, suffix: string): number | undefined {
  const prefix = file.slice(0, file.length - suffix.length);
  if (!PID_PREFIX.test(prefix)) {
    return undefined;
  }
  const pid = Number.parseInt(prefix, DECIMAL);
  if (Number.isSafeInteger(pid) && pid > 0 && pid <= MAX_POSIX_PID) {
    return pid;
  }
  return undefined;
}

/** What is asked of the host about a key file's pid: whether any process has it now. */
interface PeerPresence {
  readonly processes: Pick<ProcessSignals, "presenceOf">;
}

function tryReapDeadPeerKey(path: string): void {
  try {
    reapStalePeerKey(path);
  } catch (error: unknown) {
    if (hasErrnoCode(error, UNLINK_ABSENT_CODES)) {
      return;
    }
    process.stderr.write(`seatd-pipe: failed to reap stale peer key ${path}: ${describeError(error)}\n`);
  }
}

function inspectPeerKeyEntry(
  sessionsDir: string,
  entry: { readonly file: string; readonly suffix: string; readonly host: PeerPresence },
): PeerKeyMatch | undefined {
  const { file, suffix, host } = entry;
  const path = `${sessionsDir}/${file}`;
  const pid = keyPidOf(file, suffix);
  // A key is stale only once the host says no process has its pid at all; one it cannot answer for is kept.
  if (pid !== undefined && host.processes.presenceOf({ pid }) === "gone") {
    tryReapDeadPeerKey(path);
    return undefined;
  }
  const token = readPeerKey(path);
  if (token === undefined) {
    return undefined;
  }
  return { isLivePid: pid !== undefined, token };
}

function readSessionsEntries(sessionsDir: string): string[] | undefined {
  try {
    return readdirSync(sessionsDir);
  } catch (error: unknown) {
    if (hasErrnoCode(error, REGISTRY_READ_UNAVAILABLE_CODES)) {
      return undefined;
    }
    throw error;
  }
}

function lookupPeerKey(sessionsDir: string, suffix: string, host: PeerPresence): string | undefined {
  const entries = readSessionsEntries(sessionsDir);
  if (entries === undefined) {
    return undefined;
  }
  let liveToken: string | undefined;
  let fallbackToken: string | undefined;
  for (const file of entries.filter((name) => name.endsWith(suffix))) {
    const match = inspectPeerKeyEntry(sessionsDir, { file, suffix, host });
    if (match?.isLivePid === true) {
      liveToken ??= match.token;
    } else if (match !== undefined) {
      fallbackToken ??= match.token;
    }
  }
  return liveToken ?? fallbackToken;
}

export type { PeerPresence };
export {
  hasControlledMode,
  hasErrnoCode,
  lookupPeerKey,
  PRIVATE_FILE,
  readPeerOwnerUid,
  reapStalePeerKey,
  removePeerPathIfThere,
  unlinkPeerPath,
  writeAtomicPeerKey,
};
