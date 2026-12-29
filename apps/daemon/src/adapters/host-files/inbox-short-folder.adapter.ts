import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { hasErrorCode } from "@seatd/protocol/thrown-error";
import type { InboxFolderError } from "#features/messaging/inbox-folder.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { SEAT_NAME_MAX_BYTES } from "#kernel/seat-name.ts";
import {
  canonicalDirOf,
  isPrivateRuntimeDir,
  isSafeShortParent,
  OWNER_ONLY_DIRECTORY_MODE,
  parentDirOf,
  verifyAndSealDir,
} from "./inbox-short-dirs.adapter.ts";

/*
 * Rollback-safe short-path placement for `<root>/inbox`. `<root>/inbox` is always kept as a real `0700` owner-only
 * directory so older daemons never refuse it on rollback. When `<root>/inbox/<64-byte-seat>.sock` would exceed the
 * host's `sun_path` limit, the daemon allocates or reuses an `0700` short directory under the user's private runtime
 * folder (`$XDG_RUNTIME_DIR` / `/run/user/<uid>` on Linux) or sticky `/tmp` (`/private/tmp` on macOS), records
 * `<root>/inbox/.target -> <shortFolder>`, binds sockets in `<shortFolder>/<name>.sock`, and mirrors per-seat
 * `<root>/inbox/<name>.sock` symlinks so open sessions still find their old `<root>/inbox/<name>.sock` path.
 */

const RUNTIME_TAG_HEX_LENGTH = 12;
const MKDTEMP_SUFFIX_LENGTH = 6;
const SHORT_PREFIX = "si-";
const INBOX_ENTRY = "inbox";
const SHORT_TARGET_LINK = ".target";
const SOCKET_SUFFIX = ".sock";
const IGNORED_RMDIR_ERRORS: ReadonlySet<string> = new Set(["ENOENT", "ENOTEMPTY", "EEXIST"]);
const IGNORED_UNLINK_ERRORS: ReadonlySet<string> = new Set(["ENOENT"]);
const encoder = new TextEncoder();

interface InboxPlacementOptions {
  readonly root: string;
  readonly socketPathBytes?: number | undefined;
  readonly runtimeDir?: string | undefined;
  readonly tmpDir?: string | undefined;
}

interface PreparedInboxPlacement {
  readonly directPath: string;
  readonly activePath: string;
  readonly isExternal: boolean;
}

interface ShortAllocContext {
  readonly directPath: string;
  readonly socketPathBytes: number;
  readonly uid: number | undefined;
}

function longestSeatNameAt(folderPath: string, limitBytes: number): number {
  return limitBytes - encoder.encode(`${folderPath}/`).byteLength - encoder.encode(SOCKET_SUFFIX).byteLength;
}

function inboxNameMaxBytesOf(options: InboxPlacementOptions & { readonly socketPathBytes: number }): number {
  const { socketPathBytes } = options;
  const direct = longestSeatNameAt(`${options.root}/${INBOX_ENTRY}`, socketPathBytes);
  if (direct >= SEAT_NAME_MAX_BYTES) {
    return SEAT_NAME_MAX_BYTES;
  }
  const uid = process.getuid?.();
  const runtime = isPrivateRuntimeDir(options.runtimeDir, uid);
  if (runtime !== undefined) {
    const sample = `${runtime}/${SHORT_PREFIX}${"0".repeat(RUNTIME_TAG_HEX_LENGTH)}`;
    if (longestSeatNameAt(sample, socketPathBytes) >= SEAT_NAME_MAX_BYTES) {
      return SEAT_NAME_MAX_BYTES;
    }
  }
  const tmpCanonical = canonicalDirOf(options.tmpDir ?? "/tmp");
  if (tmpCanonical !== undefined && isSafeShortParent(tmpCanonical, uid)) {
    const sample = `${tmpCanonical}/${SHORT_PREFIX}${"0".repeat(MKDTEMP_SUFFIX_LENGTH)}`;
    const viaTmp = longestSeatNameAt(sample, socketPathBytes);
    return Math.min(SEAT_NAME_MAX_BYTES, Math.max(direct, viaTmp));
  }
  return Math.min(SEAT_NAME_MAX_BYTES, direct);
}

function unlinkOwnedSymlink(linkPath: string, uid: number | undefined): void {
  const stat = lstatSync(linkPath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink() !== true) {
    return;
  }
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error("the inbox target link is not owned by this user");
  }
  try {
    unlinkSync(linkPath);
  } catch (error: unknown) {
    if (!hasErrorCode(error, IGNORED_UNLINK_ERRORS)) {
      throw error;
    }
  }
}

function ensureDirectInboxDir(directPath: string, uid: number | undefined): Result<void, InboxFolderError> {
  const existing = lstatSync(directPath, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink() === true) {
    if (uid !== undefined && existing.uid !== uid) {
      return err({ path: directPath, detail: "the inbox folder is not an owner-only directory" });
    }
    unlinkSync(directPath);
  }
  mkdirSync(directPath, { recursive: true, mode: OWNER_ONLY_DIRECTORY_MODE });
  if (!verifyAndSealDir(directPath, { uid, isAlreadyPrivateRequired: false })) {
    return err({ path: directPath, detail: "the inbox folder is not an owner-only directory" });
  }
  return ok();
}

function reusableShortTarget(context: ShortAllocContext): string | undefined {
  const { directPath, socketPathBytes, uid } = context;
  const pointerPath = `${directPath}/${SHORT_TARGET_LINK}`;
  const linkStat = lstatSync(pointerPath, { throwIfNoEntry: false });
  if (linkStat?.isSymbolicLink() !== true || (uid !== undefined && linkStat.uid !== uid)) {
    return undefined;
  }
  const target = readlinkSync(pointerPath);
  const improvesRoom =
    longestSeatNameAt(target, socketPathBytes) > longestSeatNameAt(directPath, socketPathBytes);
  if (!(target.startsWith("/") && improvesRoom)) {
    return undefined;
  }
  const isVerified =
    isSafeShortParent(parentDirOf(target), uid) &&
    verifyAndSealDir(target, { uid, isAlreadyPrivateRequired: true });
  if (!isVerified) {
    return undefined;
  }
  return target;
}

function allocateShortFolder(options: InboxPlacementOptions, context: ShortAllocContext): string | undefined {
  const { directPath, socketPathBytes, uid } = context;
  const runtime = isPrivateRuntimeDir(options.runtimeDir, uid);
  if (runtime !== undefined) {
    const tag = new Bun.CryptoHasher("sha256")
      .update(canonicalDirOf(options.root) ?? options.root)
      .digest("hex")
      .slice(0, RUNTIME_TAG_HEX_LENGTH);
    const candidate = `${runtime}/${SHORT_PREFIX}${tag}`;
    if (longestSeatNameAt(candidate, socketPathBytes) >= SEAT_NAME_MAX_BYTES) {
      mkdirSync(candidate, { recursive: true, mode: OWNER_ONLY_DIRECTORY_MODE });
      if (verifyAndSealDir(candidate, { uid, isAlreadyPrivateRequired: false })) {
        return candidate;
      }
    }
  }
  const tmpCanonical = canonicalDirOf(options.tmpDir ?? "/tmp");
  if (tmpCanonical !== undefined && isSafeShortParent(tmpCanonical, uid)) {
    const sample = `${tmpCanonical}/${SHORT_PREFIX}${"0".repeat(MKDTEMP_SUFFIX_LENGTH)}`;
    if (longestSeatNameAt(sample, socketPathBytes) > longestSeatNameAt(directPath, socketPathBytes)) {
      const created = mkdtempSync(`${tmpCanonical}/${SHORT_PREFIX}`);
      chmodSync(created, OWNER_ONLY_DIRECTORY_MODE);
      if (verifyAndSealDir(created, { uid, isAlreadyPrivateRequired: true })) {
        return created;
      }
    }
  }
  return undefined;
}

function writeTargetPointer(
  directPath: string,
  pointer: { readonly target: string; readonly uid: number | undefined },
): void {
  const pointerPath = `${directPath}/${SHORT_TARGET_LINK}`;
  const existing = lstatSync(pointerPath, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (!existing.isSymbolicLink() || (pointer.uid !== undefined && existing.uid !== pointer.uid)) {
      throw new Error("the inbox target link is not an owned symbolic link");
    }
    unlinkSync(pointerPath);
  }
  symlinkSync(pointer.target, pointerPath);
}

function prepareInboxPlacement(
  options: InboxPlacementOptions,
): Result<PreparedInboxPlacement, InboxFolderError> {
  const directPath = `${options.root}/${INBOX_ENTRY}`;
  const uid = process.getuid?.();
  try {
    const directReady = ensureDirectInboxDir(directPath, uid);
    if (!directReady.ok) {
      return directReady;
    }
    const { socketPathBytes } = options;
    if (
      socketPathBytes === undefined ||
      longestSeatNameAt(directPath, socketPathBytes) >= SEAT_NAME_MAX_BYTES
    ) {
      unlinkOwnedSymlink(`${directPath}/${SHORT_TARGET_LINK}`, uid);
      return ok({ directPath, activePath: directPath, isExternal: false });
    }
    const context: ShortAllocContext = { directPath, socketPathBytes, uid };
    const reused = reusableShortTarget(context);
    if (reused !== undefined) {
      return ok({ directPath, activePath: reused, isExternal: true });
    }
    const allocated = allocateShortFolder(options, context);
    if (allocated !== undefined) {
      writeTargetPointer(directPath, { target: allocated, uid });
      return ok({ directPath, activePath: allocated, isExternal: true });
    }
    unlinkOwnedSymlink(`${directPath}/${SHORT_TARGET_LINK}`, uid);
    return ok({ directPath, activePath: directPath, isExternal: false });
  } catch (error: unknown) {
    let detail = "the inbox folder could not be changed";
    if (error instanceof Error) {
      detail = error.message;
    }
    return err({ path: directPath, detail });
  }
}

function releaseTargetPointer(linkPath: string, uid: number | undefined): void {
  const stat = lstatSync(linkPath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink() !== true || (uid !== undefined && stat.uid !== uid)) {
    return;
  }
  try {
    unlinkSync(linkPath);
  } catch (error: unknown) {
    if (!hasErrorCode(error, IGNORED_UNLINK_ERRORS)) {
      throw error;
    }
  }
}

function releaseExternalInboxFolder(placement: PreparedInboxPlacement): void {
  if (!placement.isExternal) {
    return;
  }
  releaseTargetPointer(`${placement.directPath}/${SHORT_TARGET_LINK}`, process.getuid?.());
  try {
    rmdirSync(placement.activePath);
  } catch (error: unknown) {
    if (!hasErrorCode(error, IGNORED_RMDIR_ERRORS)) {
      throw error;
    }
  }
}

export type { InboxPlacementOptions, PreparedInboxPlacement };
export {
  inboxNameMaxBytesOf,
  longestSeatNameAt,
  prepareInboxPlacement,
  releaseExternalInboxFolder,
  SHORT_TARGET_LINK,
};
