import { chmodSync, lstatSync, readdirSync, symlinkSync, unlinkSync } from "node:fs";
import { codeOf, hasErrorCode } from "@seatd/protocol/thrown-error";
import type { InboxFolder, InboxFolderError } from "#features/messaging/inbox-folder.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import {
  type InboxPlacementOptions,
  longestSeatNameAt,
  type PreparedInboxPlacement,
  prepareInboxPlacement,
  releaseExternalInboxFolder,
} from "./inbox-short-folder.adapter.ts";

const OWNER_ONLY_SOCKET_MODE = 0o600;
const SOCKET_SUFFIX = ".sock";
const INBOX_FOLDER = "inbox";
const MISSING = "ENOENT";
const SOCKET_PROBE_TIMEOUT_MS = 200;
const PROVEN_DEAD_SOCKET_CODES: ReadonlySet<string> = new Set(["ENOENT", "ECONNREFUSED", "ENOTSOCK"]);

function detailOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "the inbox folder could not be changed";
}

function failed(path: string, error: unknown): Result<never, InboxFolderError> {
  return err({ path, detail: detailOf(error) });
}

interface OwnedEntry {
  readonly uid: number;
  isSocket(): boolean;
  isSymbolicLink(): boolean;
}

function isOurs(stat: OwnedEntry): boolean {
  return (stat.isSocket() || stat.isSymbolicLink()) && stat.uid === process.getuid?.();
}

function isSingleEntryName(name: string): boolean {
  return name.length > 0 && !name.includes("/") && !name.includes("\u0000") && name !== "." && name !== "..";
}

function seatNameInFolder(folder: string, socketPath: string): string | undefined {
  const prefix = `${folder}/`;
  if (!(socketPath.startsWith(prefix) && socketPath.endsWith(SOCKET_SUFFIX))) {
    return undefined;
  }
  const name = socketPath.slice(prefix.length, -SOCKET_SUFFIX.length);
  if (!isSingleEntryName(name)) {
    return undefined;
  }
  return name;
}

function mirrorDirectLink(
  directPath: string,
  mirror: { readonly name: string; readonly targetSocketPath: string },
): Result<void, InboxFolderError> {
  const linkPath = socketPathIn(directPath, mirror.name);
  try {
    const existing = lstatSync(linkPath, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (!isOurs(existing)) {
        return err({
          path: linkPath,
          detail: "an entry that is not an owned socket or link is already there",
        });
      }
      unlinkSync(linkPath);
    }
    symlinkSync(mirror.targetSocketPath, linkPath);
  } catch (error: unknown) {
    return failed(linkPath, error);
  }
  return ok();
}

function sealInboxSocket(
  placement: PreparedInboxPlacement,
  socketPath: string,
): Result<void, InboxFolderError> {
  try {
    const stat = lstatSync(socketPath);
    const uid = process.getuid?.();
    if (!stat.isSocket() || (uid !== undefined && stat.uid !== uid)) {
      return err({ path: socketPath, detail: "the inbox path is not an owned socket" });
    }
    chmodSync(socketPath, OWNER_ONLY_SOCKET_MODE);
  } catch (error: unknown) {
    return failed(socketPath, error);
  }
  if (!placement.isExternal) {
    return ok();
  }
  const seatName = seatNameInFolder(placement.activePath, socketPath);
  if (seatName === undefined) {
    return ok();
  }
  return mirrorDirectLink(placement.directPath, { name: seatName, targetSocketPath: socketPath });
}

/**
 * `<root>/inbox` on disk (with sockets bound in a short `0700` runtime/tmp directory and mirrored via per-seat symlinks
 * inside `<root>/inbox` when `<root>` leaves less than 64 bytes for `<name>.sock`). Bun.write ignores a mode and Bun
 * has no chmod or symlink, so the folder, the seal and the alias link go through node:fs (CONTRIBUTING.md).
 */
function createInboxFolder(options: InboxPlacementOptions): InboxFolder {
  const initialDirect = `${options.root}/${INBOX_FOLDER}`;
  let placement: PreparedInboxPlacement = {
    directPath: initialDirect,
    activePath: initialDirect,
    isExternal: false,
  };
  return {
    get path(): string {
      return placement.activePath;
    },
    prepare(): Result<void, InboxFolderError> {
      const prepared = prepareInboxPlacement(options);
      if (!prepared.ok) {
        return prepared;
      }
      placement = prepared.value;
      return ok();
    },
    socketPathOf(name: string): string {
      return socketPathIn(placement.activePath, name);
    },
    seal(socketPath: string): Result<void, InboxFolderError> {
      return sealInboxSocket(placement, socketPath);
    },
    link(alias: string, target: string): Result<void, InboxFolderError> {
      const linked = linkAlias(placement.activePath, { alias, target });
      if (!(linked.ok && placement.isExternal)) {
        return linked;
      }
      return mirrorDirectLink(placement.directPath, {
        name: alias,
        targetSocketPath: socketPathIn(placement.activePath, target),
      });
    },
    remove(name: string): Result<void, InboxFolderError> {
      const removed = removeEntry(placement.activePath, name);
      if (!(removed.ok && placement.isExternal)) {
        return removed;
      }
      return removeEntry(placement.directPath, name);
    },
    entries(): Result<readonly string[], InboxFolderError> {
      const active = listEntries(placement.activePath);
      if (!(active.ok && placement.isExternal)) {
        return active;
      }
      const direct = listEntries(placement.directPath);
      if (!direct.ok) {
        return direct;
      }
      return ok([...new Set([...active.value, ...direct.value])]);
    },
    isSocketAlive(socketPath: string): Promise<boolean> {
      return probeSocketAlive(socketPath);
    },
    release(): void {
      releaseExternalInboxFolder(placement);
    },
  };
}

function probeSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (isAlive: boolean): void => {
      clearTimeout(timer);
      resolve(isAlive);
    };
    const timer = setTimeout(() => {
      finish(true);
    }, SOCKET_PROBE_TIMEOUT_MS);
    void Bun.connect({
      unix: socketPath,
      socket: {
        open(socket: Bun.Socket): void {
          finish(true);
          socket.end();
        },
        data(): void {
          // Probe ignores any payload bytes.
        },
        error(_socket: Bun.Socket, error: Error): void {
          finish(!hasErrorCode(error, PROVEN_DEAD_SOCKET_CODES));
        },
        close(): void {
          finish(true);
        },
        connectError(_socket: Bun.Socket, error: Error): void {
          finish(!hasErrorCode(error, PROVEN_DEAD_SOCKET_CODES));
        },
      },
    }).catch((error: unknown) => {
      finish(!hasErrorCode(error, PROVEN_DEAD_SOCKET_CODES));
    });
  });
}

function socketPathIn(folder: string, name: string): string {
  if (!isSingleEntryName(name)) {
    throw new Error("inbox socket name must be a single directory entry");
  }
  return `${folder}/${name}${SOCKET_SUFFIX}`;
}

function linkAlias(
  folder: string,
  names: { readonly alias: string; readonly target: string },
): Result<void, InboxFolderError> {
  const { alias, target } = names;
  if (!(isSingleEntryName(alias) && isSingleEntryName(target))) {
    return err({ path: folder, detail: "inbox alias and target must be single directory entries" });
  }
  const linkPath = socketPathIn(folder, alias);
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) {
      return err({ path: linkPath, detail: "an entry that is not a link is already there" });
    }
    unlinkSync(linkPath);
  } catch (error: unknown) {
    if (codeOf(error) !== MISSING) {
      return failed(linkPath, error);
    }
  }
  try {
    symlinkSync(`${target}${SOCKET_SUFFIX}`, linkPath);
  } catch (error: unknown) {
    return failed(linkPath, error);
  }
  return ok();
}

function removeEntry(folder: string, name: string): Result<void, InboxFolderError> {
  if (!isSingleEntryName(name)) {
    return err({ path: folder, detail: "inbox entry name must be a single directory entry" });
  }
  const entryPath = socketPathIn(folder, name);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(entryPath);
  } catch (error: unknown) {
    if (codeOf(error) === MISSING) {
      return ok();
    }
    return failed(entryPath, error);
  }
  if (!isOurs(stat)) {
    return ok();
  }
  try {
    unlinkSync(entryPath);
  } catch (error: unknown) {
    return failed(entryPath, error);
  }
  return ok();
}

function listEntries(folder: string): Result<readonly string[], InboxFolderError> {
  try {
    const names = readdirSync(folder).flatMap((entry) => {
      if (entry.endsWith(SOCKET_SUFFIX)) {
        return [entry.slice(0, -SOCKET_SUFFIX.length)];
      }
      return [];
    });
    return ok(names);
  } catch (error: unknown) {
    return failed(folder, error);
  }
}

/**
 * The longest seat name whose socket, `<root>/inbox/<name>.sock`, fits a host that binds socket paths of at most
 * `limitBytes`. A longer one would get a socket only Bun can reach, or none (docs/harness-profiles.md).
 */
function longestSeatNameIn(root: string, limitBytes: number): number {
  return longestSeatNameAt(`${root}/${INBOX_FOLDER}`, limitBytes);
}

export { createInboxFolder, longestSeatNameIn };
