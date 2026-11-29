import { chmodSync } from "node:fs";
import { err, ok, type Result } from "#kernel/result.ts";

const OWNER_ONLY_SOCKET_MODE = 0o600;

/** Why a socket file could not be sealed: the file system's words. */
interface SocketSealFailure {
  readonly reason: string;
}

function detailOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "the socket file could not be sealed";
}

/**
 * Seals one bound socket file owner-only. `Bun.listen` leaves a unix socket with the process umask's
 * permissions, and the daemon's socket is its authority: whoever can reach it may launch. Bun has no
 * chmod, so the seal goes through node:fs (11-bun-native-policy.md), as the inbox folder's does.
 */
function sealSocketFile(socketPath: string): Result<void, SocketSealFailure> {
  try {
    chmodSync(socketPath, OWNER_ONLY_SOCKET_MODE);
  } catch (error) {
    return err({ reason: `cannot seal the socket at ${socketPath}: ${detailOf(error)}` });
  }
  return ok();
}

export { sealSocketFile };
