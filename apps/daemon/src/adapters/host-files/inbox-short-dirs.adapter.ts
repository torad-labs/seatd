import { chmodSync, lstatSync, realpathSync, type Stats } from "node:fs";
import { hasErrorCode } from "@seatd/protocol/thrown-error";

/*
 * No-follow (`lstatSync` + `(dev, ino)` verification) directory inspection and `0700` sealing for short inbox-socket
 * folders on Linux (`$XDG_RUNTIME_DIR` / `/run/user/<uid>`) and macOS/Linux sticky `/tmp` (`/private/tmp`).
 */

const OWNER_ONLY_DIRECTORY_MODE = 0o700;
const PERMISSION_BITS_RANGE = 0o1000;
const OWNER_PERMISSIONS_RANGE = 0o100;
const STICKY_BIT = 0o1000;
const STICKY_MODULUS = 2;
const ROOT_UID = 0;
const EXPECTED_DIR_ERRORS: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"]);

function isOwnerPrivateMode(mode: number): boolean {
  return mode % OWNER_PERMISSIONS_RANGE === 0;
}

function hasStickyBit(mode: number): boolean {
  return Math.trunc(mode / STICKY_BIT) % STICKY_MODULUS === 1;
}

function parentDirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  if (slash <= 0) {
    return "/";
  }
  return path.slice(0, slash);
}

function realDirStat(path: string): Stats | undefined {
  let stat: Stats | undefined;
  try {
    stat = lstatSync(path, { throwIfNoEntry: false });
  } catch (error: unknown) {
    if (hasErrorCode(error, EXPECTED_DIR_ERRORS)) {
      return undefined;
    }
    throw error;
  }
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    return undefined;
  }
  return stat;
}

function canonicalDirOf(path: string | undefined): string | undefined {
  if (path === undefined || !path.startsWith("/")) {
    return undefined;
  }
  try {
    return realpathSync(path);
  } catch (error: unknown) {
    if (hasErrorCode(error, EXPECTED_DIR_ERRORS)) {
      return undefined;
    }
    throw error;
  }
}

function isPrivateRuntimeDir(runtimeDir: string | undefined, uid: number | undefined): string | undefined {
  const canonical = canonicalDirOf(runtimeDir);
  if (canonical === undefined || uid === undefined) {
    return undefined;
  }
  const stat = realDirStat(canonical);
  if (stat !== undefined && stat.uid === uid && isOwnerPrivateMode(stat.mode)) {
    return canonical;
  }
  return undefined;
}

function isSafeShortParent(parentPath: string, uid: number | undefined): boolean {
  const canonical = canonicalDirOf(parentPath);
  if (canonical === undefined || canonical !== parentPath || uid === undefined) {
    return false;
  }
  const stat = realDirStat(canonical);
  if (stat === undefined) {
    return false;
  }
  if (stat.uid === uid && isOwnerPrivateMode(stat.mode)) {
    return true;
  }
  return (stat.uid === ROOT_UID || stat.uid === uid) && hasStickyBit(stat.mode);
}

function verifyAndSealDir(
  path: string,
  options: { readonly uid: number | undefined; readonly isAlreadyPrivateRequired: boolean },
): boolean {
  const before = realDirStat(path);
  if (before === undefined) {
    return false;
  }
  if (options.uid !== undefined && before.uid !== options.uid) {
    return false;
  }
  if (options.isAlreadyPrivateRequired && !isOwnerPrivateMode(before.mode)) {
    return false;
  }
  if (before.mode % PERMISSION_BITS_RANGE !== OWNER_ONLY_DIRECTORY_MODE) {
    chmodSync(path, OWNER_ONLY_DIRECTORY_MODE);
  }
  const after = realDirStat(path);
  if (after === undefined) {
    return false;
  }
  const isSameInode = after.dev === before.dev && after.ino === before.ino;
  const isSameOwner = options.uid === undefined || after.uid === options.uid;
  return isSameInode && isSameOwner && isOwnerPrivateMode(after.mode);
}

export {
  canonicalDirOf,
  isPrivateRuntimeDir,
  isSafeShortParent,
  OWNER_ONLY_DIRECTORY_MODE,
  parentDirOf,
  verifyAndSealDir,
};
