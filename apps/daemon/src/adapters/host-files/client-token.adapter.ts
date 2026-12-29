import { chmodSync, mkdirSync } from "node:fs";
import { replacePrivateFile } from "@seatd/host/files/private-file";
import { pathInRoot } from "@seatd/protocol/root-folder";
import { messageOf } from "@seatd/protocol/thrown-error";
import type {
  ClientTokenRepository,
  ClientTokenWriteFailure,
} from "#features/access/client-token.repository.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { type ClientPrincipal, formatPrincipal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";

const OWNER_ONLY_DIRECTORY_MODE = 0o700;
const OWNER_ONLY_FILE_MODE = 0o600;
/** The random bytes in a token file's temporary sibling name, which is 32 hex characters. */
const TEMP_NAME_BYTES = 16;

interface ClientTokenRepositoryDeps {
  /** The daemon's root folder, which holds `host.token` and each role's `<role>.token`. */
  readonly root: AbsolutePath;
  readonly ids: IdSource;
  /** Told once for each token that is in place but whose folder could not be synced. */
  readonly logger: Logger;
}

/**
 * Where a client's token lives: `<root>/host.token` for the host, `<root>/<role>.token` for a role.
 * A role's name is lowercase letters, digits and `-`, so the name is always one plain file name.
 */
function clientTokenPathOf(root: AbsolutePath, client: ClientPrincipal): AbsolutePath {
  const path = pathInRoot(root, `${formatPrincipal(client)}.token`);
  const parsed = parseAbsolutePath(path);
  if (!parsed.ok) {
    throw new Error(`the token path ${path} is not absolute`);
  }
  return parsed.value;
}

/**
 * The client token files on disk, the host's and each role's. The root folder is created or
 * tightened to 0700, and the token is written through the one whole-file write every app uses
 * (`@seatd/host/files/private-file`): a sibling only this call can have created, at 0600 whatever the
 * umask, synced, renamed over the real file, and the folder synced. A reader never sees an empty or
 * partial token, and never a token readable by anyone else (`server/auth/HostToken.kt:57-71`), a
 * power cut included.
 */
function createClientTokenRepository(deps: ClientTokenRepositoryDeps): ClientTokenRepository {
  const { root, ids, logger } = deps;
  return {
    write(client: ClientPrincipal, token: string): Result<void, ClientTokenWriteFailure> {
      const path = clientTokenPathOf(root, client);
      try {
        mkdirSync(root, { recursive: true, mode: OWNER_ONLY_DIRECTORY_MODE });
        // A root created 0755 by an older boot is not covered by mkdir's mode.
        chmodSync(root, OWNER_ONLY_DIRECTORY_MODE);
      } catch (error) {
        return err({ path, reason: messageOf(error) });
      }
      const replaced = replacePrivateFile(path, new TextEncoder().encode(token), {
        mode: OWNER_ONLY_FILE_MODE,
        unique: ids.token(TEMP_NAME_BYTES),
      });
      if (replaced.ok) {
        if (replaced.value.folderSync === "unconfirmed") {
          logger.warn("the client token is written, but its folder could not be synced", {
            path,
            reason: messageOf(replaced.value.cause),
          });
        }
        return ok();
      }
      const { cause, leftover } = replaced.error;
      let reason = messageOf(cause);
      if (leftover !== undefined) {
        // A leftover 0600 sibling in a 0700 root is no leak, but it is said.
        reason = `${reason}; temp sibling cleanup failed: ${leftover}`;
      }
      return err({ path, reason });
    },
  };
}

export type { ClientTokenRepositoryDeps };
export { createClientTokenRepository };
