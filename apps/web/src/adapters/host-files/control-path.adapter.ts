import { chmodSync, lstatSync } from "node:fs";

/*
 * Read and sealed through `lstatSync` and `chmodSync`, since `node:fs`'s `promises` also writes files and is not
 * imported outside the one whole-file write (`one-atomic-replace`).
 */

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
function lstatControlPath(path: string): Promise<ControlPathStats | undefined> {
  try {
    const stats = lstatSync(path);
    return Promise.resolve({
      uid: stats.uid,
      mode: stats.mode,
      isDirectory: stats.isDirectory(),
      isSocket: stats.isSocket(),
      isSymbolicLink: stats.isSymbolicLink(),
    });
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return Promise.resolve(undefined);
    }
    return Promise.reject(error);
  }
}

const OWNER_ONLY_SOCKET_MODE = 0o600;

/**
 * Seals the management socket owner-only, as the daemon seals its own: a socket is created with the process's
 * umask, and whoever can connect to this one is given browser sessions without a token.
 */
function sealControlSocket(path: string): Promise<void> {
  try {
    chmodSync(path, OWNER_ONLY_SOCKET_MODE);
    return Promise.resolve();
  } catch (error) {
    return Promise.reject(error);
  }
}

export type { ControlPathStats };
export { lstatControlPath, sealControlSocket };
