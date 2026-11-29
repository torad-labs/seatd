import { chmodSync } from "node:fs";
import { err, ok, type Result } from "#kernel/result.ts";

const OWNER_ONLY_SOCKET_MODE = 0o600;

/** Why a socket file could not be sealed: the file system's words. */
interface SocketSealFailure {
  readonly reason: string;
}

function _detailOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "the socket file could not be sealed";
}

/**
 * Seals the bound `holder.sock` owner-only. `Bun.listen` leaves a unix socket with the process umask's permissions;
 * the 0700 root and the token already keep other users out, and the seal makes the socket say so itself, as the
 * feature daemon's does. Bun has no chmod, so the seal goes through node:fs (11-bun-native-policy.md).
 */
function sealSocketFile(socketPath: string): Result<void, SocketSealFailure> {
  try {
    chmodSync(socketPath, OWNER_ONLY_SOCKET_MODE);
  } catch (error) {
    return err({ reason: `cannot seal the socket at ${socketPath}: ${_detailOf(error)}` });
  }
  return ok();
}

export { sealSocketFile };
