import { chmodSync, lstatSync, mkdirSync, readdirSync, symlinkSync, unlinkSync } from "node:fs";
import type { InboxFolder, InboxFolderError } from "#features/messaging/inbox-folder.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";

const OWNER_ONLY_DIRECTORY_MODE = 0o700;
const OWNER_ONLY_SOCKET_MODE = 0o600;
const SOCKET_SUFFIX = ".sock";
const INBOX_FOLDER = "inbox";
const MISSING = "ENOENT";
const SOCKET_PROBE_TIMEOUT_MS = 200;

function detailOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "the inbox folder could not be changed";
}

function failed(path: string, error: unknown): Result<never, InboxFolderError> {
  return err({ path, detail: detailOf(error) });
}

function codeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

interface OwnedEntry {
  readonly uid: number;
  isSocket(): boolean;
  isSymbolicLink(): boolean;
}

function isOurs(stat: OwnedEntry): boolean {
  return (stat.isSocket() || stat.isSymbolicLink()) && stat.uid === process.getuid?.();
}

/**
 * `<root>/inbox` on disk. Bun.write ignores a mode and Bun has no chmod or symlink, so the folder, the seal and
 * the alias link go through node:fs (11-bun-native-policy.md).
 */
function isSingleEntryName(name: string): boolean {
  return name.length > 0 && !name.includes("/") && !name.includes("\u0000") && name !== "." && name !== "..";
}

function createInboxFolder(options: { readonly root: string }): InboxFolder {
  const path = `${options.root}/${INBOX_FOLDER}`;
  return {
    path,
    prepare(): Result<void, InboxFolderError> {
      try {
        mkdirSync(path, { recursive: true, mode: OWNER_ONLY_DIRECTORY_MODE });
        const stat = lstatSync(path);
        const uid = process.getuid?.();
        if (stat.isSymbolicLink() || !stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
          return err({ path, detail: "the inbox folder is not an owner-only directory" });
        }
        chmodSync(path, OWNER_ONLY_DIRECTORY_MODE);
      } catch (error) {
        return failed(path, error);
      }
      return ok();
    },
    socketPathOf(name: string): string {
      return socketPathIn(path, name);
    },
    seal(socketPath: string): Result<void, InboxFolderError> {
      try {
        chmodSync(socketPath, OWNER_ONLY_SOCKET_MODE);
      } catch (error) {
        return failed(socketPath, error);
      }
      return ok();
    },
    link(alias: string, target: string): Result<void, InboxFolderError> {
      return linkAlias(path, alias, target);
    },
    remove(name: string): Result<void, InboxFolderError> {
      return removeEntry(path, name);
    },
    entries(): Result<readonly string[], InboxFolderError> {
      return listEntries(path);
    },
    isSocketAlive(socketPath: string): Promise<boolean> {
      return probeSocketAlive(socketPath);
    },
  };
}

const PROVEN_DEAD_SOCKET_CODES: ReadonlySet<string> = new Set(["ENOENT", "ECONNREFUSED", "ENOTSOCK"]);

function isProvenDeadSocketError(error: unknown): boolean {
  const code = codeOf(error);
  return code !== undefined && PROVEN_DEAD_SOCKET_CODES.has(code);
}

function probeSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    let isSettled = false;
    const finish = (isAlive: boolean): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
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
          finish(!isProvenDeadSocketError(error));
        },
        close(): void {
          finish(true);
        },
        connectError(_socket: Bun.Socket, error: Error): void {
          finish(!isProvenDeadSocketError(error));
        },
      },
    }).catch((error: unknown) => {
      finish(!isProvenDeadSocketError(error));
    });
  });
}

function socketPathIn(folder: string, name: string): string {
  if (!isSingleEntryName(name)) {
    throw new Error("inbox socket name must be a single directory entry");
  }
  return `${folder}/${name}${SOCKET_SUFFIX}`;
}

function linkAlias(folder: string, alias: string, target: string): Result<void, InboxFolderError> {
  if (!(isSingleEntryName(alias) && isSingleEntryName(target))) {
    return err({ path: folder, detail: "inbox alias and target must be single directory entries" });
  }
  const linkPath = socketPathIn(folder, alias);
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) {
      return err({ path: linkPath, detail: "an entry that is not a link is already there" });
    }
    unlinkSync(linkPath);
  } catch (error) {
    if (codeOf(error) !== MISSING) {
      return failed(linkPath, error);
    }
  }
  try {
    symlinkSync(`${target}${SOCKET_SUFFIX}`, linkPath);
  } catch (error) {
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
  } catch (error) {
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
  } catch (error) {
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
  } catch (error) {
    return failed(folder, error);
  }
}

/**
 * The longest seat name whose socket, `<root>/inbox/<name>.sock`, fits a host that binds socket paths of at most
 * `limitBytes`. A longer one would get a socket only Bun can reach, or none (34-seat-inbox.md).
 */
function longestSeatNameIn(root: string, limitBytes: number): number {
  const encoder = new TextEncoder();
  return (
    limitBytes -
    encoder.encode(`${root}/${INBOX_FOLDER}/`).byteLength -
    encoder.encode(SOCKET_SUFFIX).byteLength
  );
}

export { createInboxFolder, longestSeatNameIn };
