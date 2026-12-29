import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { replacePrivateFile } from "@seatd/host/files/private-file";
import type { ProcessSignals } from "@seatd/host/process-signals.port";
import { hasErrorCode, messageOf } from "@seatd/protocol/thrown-error";
import { readPrivateRecordSync } from "./private-record.adapter.ts";
import { noteWritten } from "./replace-file.adapter.ts";

const PRIVATE_FILE = 0o600;
const OWNER_PERMISSIONS_RANGE = 0o100;
const WRITE_DIGIT = /[2367]/u;
const PID_PREFIX = /^[1-9]\d*$/u;
const OCTAL = 8;
const DECIMAL = 10;
const MAX_KEY_FILE_BYTES = 4096;
const MAX_TOKEN_CHARS = 256;

const UNLINK_ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);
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

function peerOwnerUid(): number {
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
    if (hasErrorCode(error, UNLINK_ABSENT_CODES)) {
      return;
    }
    process.stderr.write(`seatd-pipe: failed to remove ${path}: ${messageOf(error)}\n`);
  }
}

function hasPrivateOwnedKey(path: string): boolean {
  const key = lstatSync(path, { throwIfNoEntry: false });
  if (key === undefined) {
    return false;
  }
  if (!key.isFile() || key.uid !== peerOwnerUid() || !hasControlledMode(key.mode, false)) {
    throw new Error("stale peer key path is not a private owned file");
  }
  return true;
}

function reapStalePeerKey(path: string): void {
  if (hasPrivateOwnedKey(path)) {
    unlinkPeerFile(path);
  }
}

/** Atomically writes a private peer key beside `path` and renames it into place so readers never see a partial key. */
function writePeerKey(path: string, token: string): void {
  hasPrivateOwnedKey(path);
  const bytes = new TextEncoder().encode(JSON.stringify({ peerToken: token }));
  const replaced = replacePrivateFile(path, bytes, { mode: PRIVATE_FILE, unique: crypto.randomUUID() });
  if (!replaced.ok) {
    if (replaced.error.leftover !== undefined) {
      process.stderr.write(`seatd-pipe: failed to remove ${replaced.error.leftover}\n`);
    }
    throw replaced.error.cause;
  }
  noteWritten(path, replaced.value);
}

/** The token in the key file at `path`, or undefined when there is none this user alone could have written. */
function readPeerKey(path: string): string | undefined {
  const read = readPrivateRecordSync(path, MAX_KEY_FILE_BYTES);
  if (read.kind === "refused") {
    process.stderr.write(`seatd-pipe: the peer key ${path} is not used: ${read.why}\n`);
  }
  if (read.kind !== "record") {
    return undefined;
  }
  try {
    const key: unknown = JSON.parse(read.text);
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
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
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
    if (hasErrorCode(error, UNLINK_ABSENT_CODES)) {
      return;
    }
    process.stderr.write(`seatd-pipe: failed to reap stale peer key ${path}: ${messageOf(error)}\n`);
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
    if (hasErrorCode(error, REGISTRY_READ_UNAVAILABLE_CODES)) {
      return undefined;
    }
    throw error;
  }
}

/** The token of a peer key for `suffix`, reaping only keys whose pid the host says no process has. */
function findPeerKey(sessionsDir: string, suffix: string, host: PeerPresence): string | undefined {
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
  findPeerKey,
  hasControlledMode,
  PRIVATE_FILE,
  peerOwnerUid,
  reapStalePeerKey,
  removeFileIfThereSync,
  unlinkPeerFile,
  writePeerKey,
};
