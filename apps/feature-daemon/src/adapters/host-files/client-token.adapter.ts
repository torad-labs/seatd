import { chmodSync, closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type {
  ClientTokenRepository,
  ClientTokenWriteFailure,
} from "#features/access/client-token.repository.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import { type ClientPrincipal, formatPrincipal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";

const OWNER_ONLY_DIRECTORY_MODE = 0o700;
const OWNER_ONLY_FILE_MODE = 0o600;
/** The random bytes in a token file's temporary sibling name, which is 32 hex characters. */
const TEMP_NAME_BYTES = 16;

function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  if ("code" in error) {
    const { code } = error;
    if (typeof code === "string") {
      return `${code}: ${error.message}`;
    }
  }
  return error.message;
}

const EXPECTED_CLEANUP_CODES: ReadonlySet<string> = new Set(["ENOENT", "EACCES", "EPERM", "EROFS", "EBUSY"]);

function removeTempSibling(sibling: string): void {
  try {
    // After a successful rename the sibling is gone, and force makes that a no-op.
    rmSync(sibling, { force: true });
  } catch (error) {
    // The write has already been reported. A leftover 0600 sibling in a 0700 root is no leak.
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      EXPECTED_CLEANUP_CODES.has(error.code)
    ) {
      return;
    }
    throw error;
  }
}

/** Runs one step of the write, and names the step and the file if it throws. */
function attempt(options: {
  readonly step: ClientTokenWriteFailure["step"];
  readonly path: AbsolutePath;
  run(): void;
}): Result<void, ClientTokenWriteFailure> {
  try {
    options.run();
    return ok();
  } catch (error) {
    return err({ step: options.step, path: options.path, reason: describeFailure(error) });
  }
}

interface ClientTokenRepositoryDeps {
  /** The daemon's root folder, which holds `host.token` and each role's `<role>.token`. */
  readonly root: AbsolutePath;
  readonly ids: IdSource;
}

/**
 * Where a client's token lives: `<root>/host.token` for the host, `<root>/<role>.token` for a role.
 * A role's name is lowercase letters, digits and `-`, so the name is always one plain file name.
 */
function clientTokenPathOf(root: AbsolutePath, client: ClientPrincipal): AbsolutePath {
  const name = `${formatPrincipal(client)}.token`;
  let joined = `${root}/${name}`;
  if (root === "/") {
    joined = `/${name}`;
  }
  const parsed = parseAbsolutePath(joined);
  if (!parsed.ok) {
    throw new Error(`the token path for ${name} under ${root} is not absolute`);
  }
  return parsed.value;
}

/**
 * The client token files on disk, the host's and each role's. The root folder is created or
 * tightened to 0700, the token is written to a sibling that only this call can have created, at
 * 0600 from the instant it exists, and the sibling is renamed over the real file. A reader never
 * sees an empty or partial token, and never a token readable by anyone else
 * (`server/auth/HostToken.kt:57-71`). `Bun.write` takes no mode, so this is the `node:fs`
 * exception in 11-bun-native-policy.md.
 */
function createClientTokenRepository(deps: ClientTokenRepositoryDeps): ClientTokenRepository {
  const { root, ids } = deps;
  return {
    write(client: ClientPrincipal, token: string): Result<void, ClientTokenWriteFailure> {
      const path = clientTokenPathOf(root, client);
      const sibling = `${path}.tmp-${ids.token(TEMP_NAME_BYTES)}`;
      let isSiblingOurs = false;

      const prepared = attempt({
        step: "prepareRoot",
        path,
        run: () => {
          mkdirSync(root, { recursive: true, mode: OWNER_ONLY_DIRECTORY_MODE });
          // A root created 0755 by an older boot is not covered by mkdir's mode.
          chmodSync(root, OWNER_ONLY_DIRECTORY_MODE);
        },
      });
      if (!prepared.ok) {
        return prepared;
      }

      try {
        const written = attempt({
          step: "writeTemp",
          path,
          run: () => {
            // "wx" is O_CREAT|O_EXCL: it never truncates a file that was already there, and the
            // file is 0600 from the instant it exists. From here on the sibling is ours to remove.
            const descriptor = openSync(sibling, "wx", OWNER_ONLY_FILE_MODE);
            isSiblingOurs = true;
            try {
              writeFileSync(descriptor, token, "utf8");
            } finally {
              closeSync(descriptor);
            }
            // A restrictive umask can only remove bits, but a token the owner cannot read is no token.
            chmodSync(sibling, OWNER_ONLY_FILE_MODE);
          },
        });
        if (!written.ok) {
          return written;
        }
        return attempt({ step: "rename", path, run: () => renameSync(sibling, path) });
      } finally {
        if (isSiblingOurs) {
          removeTempSibling(sibling);
        }
      }
    },
  };
}

export type { ClientTokenRepositoryDeps };
export { createClientTokenRepository };
