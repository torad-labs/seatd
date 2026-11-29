import { promises } from "node:fs";

/** Metadata of a path without following a final symlink, or undefined when the entry does not exist. */
interface ControlPathStats {
  readonly uid: number;
  readonly mode: number;
  readonly isDirectory: boolean;
  readonly isSocket: boolean;
  readonly isSymbolicLink: boolean;
}

function errorCodeOf(error: unknown): unknown {
  if (typeof error === "object" && error !== null && "code" in error) {
    return error.code;
  }
  return undefined;
}

/** Reads `lstat` for a web control root or socket path without following a symlink at that path. */
async function lstatControlPath(path: string): Promise<ControlPathStats | undefined> {
  try {
    const stats = await promises.lstat(path);
    return {
      uid: stats.uid,
      mode: stats.mode,
      isDirectory: stats.isDirectory(),
      isSocket: stats.isSocket(),
      isSymbolicLink: stats.isSymbolicLink(),
    };
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export type { ControlPathStats };
export { lstatControlPath };
