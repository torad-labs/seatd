import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { inboxSocketPathIn } from "./inbox-client.service.ts";

const OWNER_BITS = 0o100n;
const STICKY_BIT = 0o1000n;
const STICKY_PARITY = 2n;
const ROOT_UID = 0n;
const MAX_RECORD = 4096n;
const TRAILING_SLASHES = /\/+$/u;
const SHORT_TARGET_LINK = ".target";

interface Entry {
  readonly uid: bigint;
  readonly mode: bigint;
  readonly nlink: bigint;
  readonly size: bigint;
  readonly ino: bigint;
  readonly dev: bigint;
  isFile(): boolean;
  isSocket(): boolean;
  isDirectory(): boolean;
  isSymbolicLink?(): boolean;
}

/** Host-files adapters supply lstat: following a symlink or rounding a device/inode loses the binding. */
interface AddressFiles {
  entry(path: string): Entry | undefined;
  canonical(path: string): string;
  read(path: string): string;
}

type InboxAddressFiles = Pick<AddressFiles, "entry" | "canonical">;

function privateEntry(entry: Entry): boolean {
  const uid = process.getuid?.();
  return uid !== undefined && entry.uid === BigInt(uid) && entry.mode % OWNER_BITS === 0n;
}

function socketIdentity(files: AddressFiles, path: string): string {
  const socket = files.entry(path);
  if (!(socket?.isSocket() === true && privateEntry(socket))) {
    throw new Error("Expected a private program socket owned by this user");
  }
  return `${socket.dev}:${socket.ino}`;
}

function addressFile(root: string): string {
  return `${root}/program-address.json`;
}

function recordAt(files: AddressFiles, file: string): boolean {
  const stat = files.entry(file);
  if (!stat) {
    return false;
  }
  if (!(stat.isFile() && privateEntry(stat)) || stat.nlink !== 1n || stat.size > MAX_RECORD) {
    throw new Error("Unsafe program socket record; check the owner and permissions of the daemon root");
  }
  return true;
}

/** The default path, also used by the daemon before it publishes a custom socket. */
function socketPathIn(root: string): string {
  return pathInRoot(root, ROOT_FILE.socket);
}

/** Only an absent record selects the default. Never redirect credentials on an unsafe or stale record. */
function resolveDaemonSocket(root: string, files: AddressFiles): string {
  const file = addressFile(root);
  if (!recordAt(files, file)) {
    return socketPathIn(root);
  }
  const directory = files.entry(files.canonical(root));
  if (!(directory?.isDirectory() === true && privateEntry(directory))) {
    throw new Error("The daemon root must be a private directory owned by this user");
  }
  let record: unknown;
  const bytes = files.read(file);
  try {
    record = JSON.parse(bytes);
  } catch (cause) {
    throw new Error("Invalid program socket record; check the daemon root", { cause });
  }
  if (
    record === null ||
    typeof record !== "object" ||
    !("path" in record) ||
    typeof record.path !== "string" ||
    !record.path.startsWith("/") ||
    !("identity" in record) ||
    socketIdentity(files, record.path) !== record.identity
  ) {
    throw new Error("Program socket changed; reconnect to the current daemon root");
  }
  return record.path;
}

function parentDirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  if (slash <= 0) {
    return "/";
  }
  return path.slice(0, slash);
}

function isPrivateRealDirectory(entry: Entry | undefined): boolean {
  return entry?.isDirectory() === true && entry.isSymbolicLink?.() !== true && privateEntry(entry);
}

function isSafeInboxParent(parentEntry: Entry | undefined): boolean {
  if (parentEntry?.isDirectory() !== true || parentEntry.isSymbolicLink?.() === true) {
    return false;
  }
  if (privateEntry(parentEntry)) {
    return true;
  }
  const uid = process.getuid?.();
  if (uid === undefined) {
    return false;
  }
  const isRootOrOwner = parentEntry.uid === ROOT_UID || parentEntry.uid === BigInt(uid);
  return isRootOrOwner && (parentEntry.mode / STICKY_BIT) % STICKY_PARITY === 1n;
}

function canonicalPointerTarget(files: InboxAddressFiles, pointerPath: string): string | undefined {
  try {
    return files.canonical(pointerPath);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/**
 * Resolves `<root>/inbox/<seat>.sock`. When `<root>/inbox/<seat>.sock` is a real socket (short root or rolled-back
 * daemon), returns it directly; otherwise follows an owner-only `<root>/inbox/.target` symlink to the daemon's short
 * `0700` runtime/tmp directory so 64-byte seat names fit `sun_path`.
 */
function resolveInboxSocketPath(
  target: { readonly root: string; readonly seat: string },
  files?: InboxAddressFiles,
): string {
  const direct = inboxSocketPathIn(target.root, target.seat);
  if (files === undefined) {
    return direct;
  }
  const uid = process.getuid?.();
  const directEntry = files.entry(direct);
  if (directEntry?.isSocket() === true) {
    if (uid === undefined || directEntry.uid !== BigInt(uid)) {
      throw new Error("Unsafe inbox socket; check the owner of the daemon root");
    }
    return direct;
  }
  const inboxDir = `${target.root.replace(TRAILING_SLASHES, "")}/inbox`;
  const pointerPath = `${inboxDir}/${SHORT_TARGET_LINK}`;
  const pointerEntry = files.entry(pointerPath);
  if (pointerEntry?.isSymbolicLink?.() !== true) {
    return direct;
  }
  if (uid === undefined || pointerEntry.uid !== BigInt(uid)) {
    throw new Error("Unsafe inbox socket link; check the owner of the daemon root");
  }
  if (!isPrivateRealDirectory(files.entry(inboxDir))) {
    throw new Error("Unsafe inbox socket folder; check the owner and permissions of the inbox directory");
  }
  const resolvedFolder = canonicalPointerTarget(files, pointerPath);
  if (resolvedFolder === undefined) {
    return direct;
  }
  const isSafeTarget =
    isPrivateRealDirectory(files.entry(resolvedFolder)) &&
    isSafeInboxParent(files.entry(parentDirOf(resolvedFolder)));
  if (!isSafeTarget) {
    throw new Error("Unsafe inbox socket folder; check the owner and permissions of the inbox directory");
  }
  return `${resolvedFolder}/${target.seat}.sock`;
}

export type { AddressFiles, InboxAddressFiles };
export { addressFile, recordAt, resolveDaemonSocket, resolveInboxSocketPath, socketIdentity, socketPathIn };
