import { chmodSync, closeSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IdSource } from "#kernel/id-source.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";

/*
 * `holder.token` (doc 20 section 3), written at each start as `host.token` is: to a sibling only this call can have
 * made, at 0600 from the instant it exists, then renamed over the real file. A reader never sees an empty or partial
 * token, or one anyone else may read. `Bun.write` takes no mode, so this is the `node:fs` exception of
 * 11-bun-native-policy.md, as the feature daemon's token files are.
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

/** Writes the token into the sibling this call made, closes it, and makes sure its owner may read it. */
function _fillSibling(sibling: string, descriptor: number, token: string): void {
  try {
    writeFileSync(descriptor, token, "utf8");
  } finally {
    closeSync(descriptor);
  }
  // A restrictive umask can only remove bits, but a token its owner cannot read is no token.
  chmodSync(sibling, OWNER_ONLY_FILE_MODE);
}

function _removeSibling(sibling: string): string | undefined {
  try {
    rmSync(sibling, { force: true });
    return undefined;
  } catch (error: unknown) {
    return _describe(error);
  }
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
}

/** Writes the token file whole, or leaves the one that was there. */
export function writeHolderToken(write: TokenWrite): Result<void, TokenWriteFailure> {
  const sibling = `${write.path}.tmp-${write.ids.token(SIBLING_NAME_BYTES)}`;
  let descriptor: number;
  try {
    // "wx" is O_CREAT|O_EXCL: it never truncates a file that was there, and the file is 0600 from the instant it
    // exists. Only once it opens is the sibling this call's to remove.
    descriptor = openSync(sibling, "wx", OWNER_ONLY_FILE_MODE);
  } catch (error) {
    return err({ path: write.path, reason: _describe(error) });
  }
  try {
    _fillSibling(sibling, descriptor, write.token);
    renameSync(sibling, write.path);
    return ok();
  } catch (error) {
    const reason = _describe(error);
    const cleanupFailure = _removeSibling(sibling);
    if (cleanupFailure !== undefined) {
      return err({ path: write.path, reason: `${reason}; temp sibling cleanup failed: ${cleanupFailure}` });
    }
    return err({ path: write.path, reason });
  }
}
