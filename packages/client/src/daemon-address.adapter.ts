import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";

const OWNER_BITS = 0o100n;
const MAX_RECORD = 4096n;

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
}

/** Host-files adapters supply lstat: following a symlink or rounding a device/inode loses the binding. */
interface AddressFiles {
  entry(path: string): Entry | undefined;
  canonical(path: string): string;
  read(path: string): string;
}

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

export { type AddressFiles, addressFile, recordAt, resolveDaemonSocket, socketIdentity, socketPathIn };
