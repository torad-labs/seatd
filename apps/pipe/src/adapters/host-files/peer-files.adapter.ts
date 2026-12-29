import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { codeOf, hasErrorCode } from "@seatd/protocol/thrown-error";
import {
  hasControlledMode,
  PRIVATE_FILE,
  peerOwnerUid,
  reapStalePeerKey,
  unlinkPeerFile,
} from "./peer-key-files.adapter.ts";

const PRIVATE_FOLDER = 0o700;
const PERMISSIONS_RANGE = 0o1000;
const SOCKET_CHECK_ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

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
    mkdirSync(path, { mode: PRIVATE_FOLDER, recursive: options.isRegistry });
  } catch (error) {
    if (codeOf(error) !== "EEXIST") {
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
    if (hasErrorCode(error, SOCKET_CHECK_ABSENT_CODES)) {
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

function peerPathExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

export {
  isPrivatePeerSocket,
  ownedPeerSocketIdentity,
  peerPathExists,
  preparePeerFolder,
  reapStalePeerPaths,
  sealPeerSocket,
};
