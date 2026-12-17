import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { ClientPrincipal } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";

/** Why a client's token did not reach its file. The daemon logs it and never becomes ready. */
export interface ClientTokenWriteFailure {
  /**
   * Which step of the atomic owner-only write failed (`server/auth/HostToken.kt:55-72`). After `syncFolder` the new
   * token is in place, but its folder could not be synced, so it is not known to survive a power cut.
   */
  readonly step: "prepareRoot" | "writeTemp" | "rename" | "syncFolder";
  /** The live path the token was meant to land on, `<root>/<client>.token`. */
  readonly path: AbsolutePath;
  /** What the step reported. */
  readonly reason: string;
}

/**
 * The token files of the daemon's standing clients, the host and each configured role (05-ports.md,
 * 17-evaluation-layer.md section 2.3). The daemon writes them at each start and never reads them
 * back. The attach app reads the host's, and a role's client reads its own.
 */
export interface ClientTokenRepository {
  /**
   * Writes the client's token to `<root>/<client>.token`, where `<client>` is `host` or the role's
   * name, owner-only at 0600 and atomically: a 0700 root, an exclusive 0600 sibling, then a rename
   * over the live file (`HostToken.kt:41-72`).
   */
  write(client: ClientPrincipal, token: string): Result<void, ClientTokenWriteFailure>;
}
