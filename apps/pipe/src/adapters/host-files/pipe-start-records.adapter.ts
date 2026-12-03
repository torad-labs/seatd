import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  watch,
} from "node:fs";
import type { StartRecordStore } from "../../pipe/pipe-start-records.port.ts";
import { replacePrivateFileSync } from "./replace-file.adapter.ts";

/*
 * Confined `node:fs` for the folder where one user's launchers leave each other what a `start_session` call asked
 * (`pipe/pipe-start-intent.policy.ts`). A record there decides which model a new session starts on, so the folder is
 * the user's own and closed to everyone else, a record is written whole and renamed into place, and one is read only
 * when it is a file this user's launcher could have written: no link followed, a regular file of the reader's own
 * uid at mode 0600. Removing a record is its claim: unlinking is atomic, so exactly one caller is told it removed
 * it. Bun's file API can say none of that. `11-bun-native-policy.md` lists the exception.
 */

const OWNER_ONLY = 0o600;
const OWNER_DIR = 0o700;
const OTHERS_BITS = 0o077;
const PERMISSION_BITS = 0o777;
const MAX_RECORD_BYTES = 65_536;
const RECORD_NAME = /^[ic]\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.json$/u;
const READ_ONLY_NO_FOLLOW: number = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK;
/** What the file system answers when a record, or the folder, is not there to be used. */
const UNUSABLE_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "EROFS",
  "ENOSPC",
  "EISDIR",
  "ELOOP",
  "EEXIST",
  "EAGAIN",
  "EMFILE",
  "ENAMETOOLONG",
]);
const decoder = new TextDecoder();

function isUnusable(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    UNUSABLE_CODES.has(error.code)
  );
}

/** Runs `step`, answering `otherwise` when the file system says the record or folder cannot be used. */
function orElse<Answer>(otherwise: Answer, step: () => Answer): Answer {
  try {
    return step();
  } catch (error: unknown) {
    if (isUnusable(error)) {
      return otherwise;
    }
    throw error;
  }
}

/** Makes the folder when it is missing and answers whether it is the user's own, closed to everyone else. */
function isOwnFolder(dir: string): boolean {
  return orElse<boolean>(false, () => {
    mkdirSync(dir, { recursive: true, mode: OWNER_DIR });
    const stats = lstatSync(dir);
    return stats.isDirectory() && stats.uid === process.getuid?.() && stats.mode % (OTHERS_BITS + 1) === 0;
  });
}

function readRecord(path: string): string | undefined {
  return orElse<string | undefined>(undefined, () => {
    const descriptor = openSync(path, READ_ONLY_NO_FOLLOW);
    try {
      const stats = fstatSync(descriptor);
      const isOwn =
        stats.isFile() &&
        stats.size <= MAX_RECORD_BYTES &&
        stats.uid === process.getuid?.() &&
        stats.mode % (PERMISSION_BITS + 1) === OWNER_ONLY;
      if (!isOwn) {
        return;
      }
      const bytes = new Uint8Array(stats.size);
      const read = readSync(descriptor, bytes, 0, bytes.byteLength, 0);
      return decoder.decode(bytes.subarray(0, read));
    } finally {
      closeSync(descriptor);
    }
  });
}

/** The start records kept in `dir`. A folder that is not the user's own keeps nothing and answers nothing. */
function createStartRecordStore(dir: string): StartRecordStore {
  const isUsable = isOwnFolder(dir);
  const pathOf = (name: string): string | undefined => {
    if (isUsable && RECORD_NAME.test(name)) {
      return `${dir}/${name}`;
    }
    return undefined;
  };
  return {
    names: (): readonly string[] => {
      if (!isUsable) {
        return [];
      }
      return orElse<readonly string[]>([], () => readdirSync(dir).filter((name) => RECORD_NAME.test(name)));
    },
    read: (name: string): string | undefined => {
      const path = pathOf(name);
      if (path === undefined) {
        return undefined;
      }
      return readRecord(path);
    },
    write: (name: string, text: string): boolean => {
      const path = pathOf(name);
      if (path === undefined) {
        return false;
      }
      return orElse<boolean>(false, () => {
        replacePrivateFileSync(path, text);
        return true;
      });
    },
    remove: (name: string): boolean => {
      const path = pathOf(name);
      if (path === undefined) {
        return false;
      }
      return orElse<boolean>(false, () => {
        unlinkSync(path);
        return true;
      });
    },
    watch: (onChange: () => void): (() => void) | undefined => {
      if (!isUsable) {
        return undefined;
      }
      return orElse<(() => void) | undefined>(undefined, () => {
        const watcher = watch(dir, { persistent: false }, () => onChange());
        watcher.on("error", () => watcher.close());
        return (): void => watcher.close();
      });
    },
  };
}

export { createStartRecordStore };
