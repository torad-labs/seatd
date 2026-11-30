import { err, ok, type Result } from "#kernel/result.ts";
import type { InboxFolder, InboxFolderError } from "./inbox-folder.port.ts";

const OWNER_ONLY_DIRECTORY_MODE = 0o700;
const OWNER_ONLY_SOCKET_MODE = 0o600;

type EntryKind = "socket" | "symlink" | "file";

interface StoredEntry {
  readonly kind: EntryKind;
  readonly target: string | undefined;
}

/** The inbox folder in memory, with the disk adapter's rules and no files, for the sockets service's tests. */
export interface InboxFolderMemory extends InboxFolder {
  /** Puts a socket, a link or a file where the disk would have one, so a test can watch remove leave a file. */
  put(name: string, kind: EntryKind): void;
  /** Marks whether a socket path answers liveness probes as alive. */
  markAlive(name: string, isAlive: boolean): void;
  /** Makes the next `prepare()` call fail once with a transient error. */
  failNextPrepare(): void;
  /** The mode prepare last set on the folder (0 before it), or seal set on the socket path given. */
  modeOf(socketPath: string | undefined): number;
  /** What a link points at, undefined when the name is no link. */
  targetOf(name: string): string | undefined;
}

export function createInboxFolderMemory(options: { readonly root: string }): InboxFolderMemory {
  const path = `${options.root}/inbox`;
  const entries = new Map<string, StoredEntry>();
  const modes = new Map<string, number>();
  const alivePaths = new Set<string>();
  let folderMode = 0;
  let shouldFailNextPrepare = false;
  return {
    path,
    prepare: (): Result<void, InboxFolderError> => {
      if (shouldFailNextPrepare) {
        shouldFailNextPrepare = false;
        return err({ path, detail: "transient folder preparation failure" });
      }
      folderMode = OWNER_ONLY_DIRECTORY_MODE;
      return ok();
    },
    socketPathOf: (name: string): string => `${path}/${name}.sock`,
    seal: (socketPath: string): Result<void, InboxFolderError> => {
      modes.set(socketPath, OWNER_ONLY_SOCKET_MODE);
      return ok();
    },
    link: (alias: string, target: string): Result<void, InboxFolderError> => {
      const existing = entries.get(alias);
      if (existing !== undefined && existing.kind !== "symlink") {
        return err({ path: `${path}/${alias}.sock`, detail: "an entry that is not a link is already there" });
      }
      entries.set(alias, { kind: "symlink", target });
      return ok();
    },
    remove: (name: string): Result<void, InboxFolderError> => {
      const entry = entries.get(name);
      if (entry !== undefined && entry.kind !== "file") {
        entries.delete(name);
      }
      return ok();
    },
    entries: (): Result<readonly string[], InboxFolderError> => ok([...entries.keys()]),
    isSocketAlive: (socketPath: string): Promise<boolean> => Promise.resolve(alivePaths.has(socketPath)),
    put: (name: string, kind: EntryKind): void => {
      entries.set(name, { kind, target: undefined });
    },
    markAlive: (name: string, isAlive: boolean): void => {
      const socketPath = `${path}/${name}.sock`;
      if (isAlive) {
        alivePaths.add(socketPath);
      } else {
        alivePaths.delete(socketPath);
      }
    },
    failNextPrepare: (): void => {
      shouldFailNextPrepare = true;
    },
    modeOf: (socketPath: string | undefined): number => {
      if (socketPath === undefined) {
        return folderMode;
      }
      return modes.get(socketPath) ?? 0;
    },
    targetOf: (name: string): string | undefined => entries.get(name)?.target,
  };
}
