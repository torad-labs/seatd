import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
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

/**
 * The host token of `root` for a caller whose own token its daemon did not know. A token from the environment is a
 * seat's, minted by the seat's own daemon, so a daemon that answers it as unknown serves another root, and that
 * root's own credential is the host token beside its socket: whoever may read it may drive that root. Undefined
 * when the daemon refused for another reason, the token came from that file already, or the file cannot be used.
 */
async function rootsOwnToken(
  root: string,
  source: TokenSource,
  refused: ClientFailure,
): Promise<string | undefined> {
  if (
    source.kind !== "env" ||
    refused.kind !== "refused" ||
    refused.error !== ERROR_CODE.principalDenied ||
    refused.reason !== REFUSAL_REASON.invalidToken
  ) {
    return undefined;
  }
  const own = await readToken({ kind: "hostFile", path: pathInRoot(root, ROOT_FILE.hostToken) });
  if (!own.ok) {
    return undefined;
  }
  return own.value;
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
  const own = await rootsOwnToken(root, source, connected.error);
  if (own !== undefined) {
    const asHost = await createSeatdClient({ ...options, token: own });
    if (asHost.ok) {
      return ok(asHost.value);
    }
  }
  return err({ kind: "client", failure: connected.error });
}

export { connectToDaemon, readToken, rootsOwnToken };
