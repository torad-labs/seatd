import { replacePrivateFile } from "@seatd/host/files/private-file";
import type { IdSource } from "@seatd/host/id-source.port";
import type { Logger } from "@seatd/host/logger.port";
import { err, ok, type Result } from "#kernel/result.ts";

/*
 * `holder.token` (doc 20 section 3), written at each start as `host.token` is, through the one whole-file write every
 * app uses (`@seatd/host/files/private-file`): to a sibling only this call can have made, at 0600 whatever the umask,
 * synced, then renamed over the real file and the folder synced. A reader never sees an empty or partial token, or
 * one anyone else may read, a power cut included.
 */

const OWNER_ONLY_FILE_MODE = 0o600;
/** The random bytes in the sibling's name, which is 32 hex characters. */
const SIBLING_NAME_BYTES = 16;

function _describe(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  if ("code" in error && typeof error.code === "string") {
    return `${error.code}: ${error.message}`;
  }
  return error.message;
}

/** Why the token was not written, and at which file. */
export interface TokenWriteFailure {
  readonly path: string;
  readonly reason: string;
}

export interface TokenWrite {
  /** `holder.token`'s path in the root. */
  readonly path: string;
  readonly token: string;
  readonly ids: IdSource;
  /** Told once when the token is in place but its folder could not be synced. */
  readonly logger: Logger;
}

/** Writes the token file whole, or leaves the one that was there. */
export function writeHolderToken(write: TokenWrite): Result<void, TokenWriteFailure> {
  const replaced = replacePrivateFile(write.path, new TextEncoder().encode(write.token), {
    mode: OWNER_ONLY_FILE_MODE,
    unique: write.ids.token(SIBLING_NAME_BYTES),
  });
  if (replaced.ok) {
    if (replaced.value.folderSync === "unconfirmed") {
      write.logger.warn("the holder token is written, but its folder could not be synced", {
        path: write.path,
        reason: _describe(replaced.value.cause),
      });
    }
    return ok();
  }
  const reason = _describe(replaced.error.cause);
  if (replaced.error.leftover !== undefined) {
    return err({
      path: write.path,
      reason: `${reason}; temp sibling cleanup failed: ${replaced.error.leftover}`,
    });
  }
  return err({ path: write.path, reason });
}
