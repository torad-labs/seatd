import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { Environment } from "@seatd/protocol/variable-names";
import type { ClientFailure } from "./client-failure.ts";
import type { ConnectionFailure, TokenUnreadable } from "./connection-failure.policy.ts";
import { type AddressFiles, resolveDaemonSocket, socketPathIn } from "./daemon-address.adapter.ts";
import { chooseTokenSource, type TokenSource } from "./fleet-root.policy.ts";
import { fileErrorCause, isMissingFile, resolveRuntimeRoot } from "./root-finder.ts";
import { createSeatdClient, HANDSHAKE_TIMEOUT_MS, type SeatdClient } from "./seatd-client.ts";

/** The path of the token file that is not there: the one the source names, or the host token in the root. */
function missingTokenPath(source: TokenSource, root: string): string {
  if (source.kind === "hostFile") {
    return source.path;
  }
  return pathInRoot(root, ROOT_FILE.hostToken);
}

/**
 * The token a source names. `ok(undefined)` is the one case of no token: the file is not there. A file that
 * cannot be read, is a folder, sits under a path that is not a folder, or is empty fails with the cause and
 * the path, because "is the daemon running?" would send the caller after the wrong thing.
 */
async function readToken(source: TokenSource): Promise<Result<string | undefined, TokenUnreadable>> {
  if (source.kind === "env") {
    return ok(source.token);
  }
  let text: string;
  try {
    text = await Bun.file(source.path).text();
  } catch (error) {
    if (isMissingFile(error)) {
      return ok(undefined);
    }
    return err({ tokenPath: source.path, cause: fileErrorCause(error) });
  }
  const token = text.trim();
  if (token === "") {
    return err({ tokenPath: source.path, cause: "the file is empty" });
  }
  return ok(token);
}

/** The names a seat's own token has in its environment. */
const SEAT_TOKEN_NAMES: ReadonlySet<string> = new Set([
  SEATD_VARIABLE.seatToken.current,
  ...SEATD_VARIABLE.seatToken.former,
]);

/** Whether the token is a seat's own, from the variable every seat has, and not an attach grant or a file's. */
function isSeatsOwnToken(source: TokenSource): source is TokenSource & { readonly kind: "env" } {
  return source.kind === "env" && SEAT_TOKEN_NAMES.has(source.variable);
}

/** Whether a daemon refused a token as one it does not know, as another root's daemon answers a seat's token. */
function isUnknownToken(failure: ClientFailure): boolean {
  return (
    failure.kind === "refused" &&
    failure.error === ERROR_CODE.principalDenied &&
    failure.reason === REFUSAL_REASON.invalidToken
  );
}

/**
 * The host token of `root` for a seat of another daemon. A seat's token is minted by its own daemon, so a command the
 * seat sends to another root (`--root`) carries a token that root's daemon does not know. That root's own
 * credential is the host token beside its socket, which whoever may read it may use. It is given only to a caller
 * that is what it says: the token is the seat's own variable, the environment by itself points at another root than
 * `root`, and that root's daemon takes the token. A token no daemon knows is given nothing, on any root.
 */
async function rootsOwnToken(
  root: string,
  source: TokenSource,
  env: Environment,
): Promise<string | undefined> {
  if (!isSeatsOwnToken(source)) {
    return undefined;
  }
  const own = await resolveRuntimeRoot({ rootFlag: undefined, env });
  if (!own.ok || own.value === root) {
    return undefined;
  }
  const seat = await createSeatdClient({ socketPath: socketPathIn(own.value), token: source.token });
  if (!seat.ok) {
    return undefined;
  }
  seat.value.close();
  const host = await readToken({ kind: "hostFile", path: pathInRoot(root, ROOT_FILE.hostToken) });
  if (!host.ok) {
    return undefined;
  }
  return host.value;
}

/**
 * Finds the daemon the way the daemon finds its own root and connects as the token says: the root, the
 * socket in it, and the seat's token or the host token beside the socket; a seat reaching another root than its
 * own connects with that root's host token (`rootsOwnToken`). `seatd` and `seatd-pipe` both connect
 * through it, from `HOME` alone (docs/agent-integration.md 2.1). A failure here says which of those was missing, which two
 * names disagree, or why the token could not be read, and never what the token was.
 */
async function connectToDaemon(input: {
  readonly launcherKey?: string | undefined;
  readonly socketPath?: string;
  readonly addressFiles?: AddressFiles;
  readonly env: Environment;
  readonly rootFlag: string | undefined;
  /** Optional absolute performance.now() deadline for the command opening this connection. */
  readonly deadlineMs?: number | undefined;
}): Promise<Result<SeatdClient, ConnectionFailure>> {
  const placed = await resolveRuntimeRoot({ rootFlag: input.rootFlag, env: input.env });
  if (!placed.ok) {
    return err({ kind: "root", refusal: placed.error });
  }
  const root = placed.value;
  const chosen = chooseTokenSource({ env: input.env, root, mode: "command" });
  if (!chosen.ok) {
    return err({ kind: "nameConflict", conflict: chosen.error });
  }
  const source = chosen.value;
  const found = await readToken(source);
  if (!found.ok) {
    return err({ kind: "tokenUnreadable", ...found.error });
  }
  const token = found.value;
  if (token === undefined) {
    return err({ kind: "noToken", tokenPath: missingTokenPath(source, root) });
  }
  let { socketPath } = input;
  if (socketPath === undefined) {
    try {
      if (input.addressFiles) {
        socketPath = resolveDaemonSocket(root, input.addressFiles);
      } else {
        socketPath = socketPathIn(root);
      }
    } catch (error) {
      return err({ kind: "client", failure: { kind: "transport", reason: fileErrorCause(error) } });
    }
  }
  let handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS;
  if (input.deadlineMs !== undefined) {
    const remaining = Math.ceil(input.deadlineMs - performance.now());
    handshakeTimeoutMs = Math.min(handshakeTimeoutMs, Math.max(1, remaining));
  }
  const options = { socketPath, handshakeTimeoutMs, launcherKey: input.launcherKey };
  const connected = await createSeatdClient({ ...options, token });
  if (connected.ok) {
    return ok(connected.value);
  }
  let own: string | undefined;
  if (isUnknownToken(connected.error)) {
    own = await rootsOwnToken(root, source, input.env);
  }
  if (own !== undefined) {
    const asHost = await createSeatdClient({ ...options, token: own });
    if (asHost.ok) {
      return ok(asHost.value);
    }
  }
  return err({ kind: "client", failure: connected.error });
}

export { connectToDaemon, isSeatsOwnToken, isUnknownToken, readToken, rootsOwnToken };
