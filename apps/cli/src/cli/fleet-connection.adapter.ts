import type { ConnectionFailure } from "@seatd/client/connection-failure";
import { connectToDaemon as connectFromRoot, readToken } from "@seatd/client/fleet-connection";
import type { TokenSource } from "@seatd/client/fleet-root";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { err, type Result } from "@seatd/protocol/protocol-result";
import { hostPlatform } from "../composition/platform.ts";
import type { Environment } from "./cli-environment.types.ts";
import { startDaemonHint } from "./doctor-remediation.policy.ts";
import {
  type CliFailure,
  failureOf,
  nameConflictFailure,
  noTokenFailure,
  rootFailureOf,
  tokenUnreadableFailure,
} from "./exit-codes.policy.ts";

/** The failure with the next step a person takes on this platform when no daemon answers; any other as it is. */
function withStartHint(failure: CliFailure): CliFailure {
  if (failure.error === "NO_TOKEN" || failure.error === "UNREACHABLE") {
    return { ...failure, hint: startDaemonHint(hostPlatform()) };
  }
  return failure;
}

/** What `seatd` exits with and says when the shared connection (@seatd/client) could not be made. */
function cliFailureOf(failure: ConnectionFailure): CliFailure {
  switch (failure.kind) {
    case "root":
      return rootFailureOf(failure.refusal);
    case "nameConflict":
      return nameConflictFailure(failure.conflict);
    case "noToken":
      return withStartHint(noTokenFailure(failure.tokenPath));
    case "tokenUnreadable":
      return tokenUnreadableFailure(failure);
    default:
      return withStartHint(failureOf(failure.failure));
  }
}

/**
 * The token a source names, read as every program that connects reads it. `ok(undefined)` is the one case of no
 * token: the file is not there. A file that cannot be read fails with the cause and the path.
 */
export async function findToken(source: TokenSource): Promise<Result<string | undefined, CliFailure>> {
  const found = await readToken(source);
  if (found.ok) {
    return found;
  }
  return err(tokenUnreadableFailure(found.error));
}

/**
 * Connects to the daemon as `seatd-pipe` does, through @seatd/client, and says a failure in the CLI's own terms:
 * which of the root, the socket and the token was missing, which two names disagree, or why the token could not
 * be read, and never what the token was.
 */
export async function connectToDaemon(input: {
  readonly env: Environment;
  readonly rootFlag: string | undefined;
  readonly deadlineMs?: number | undefined;
}): Promise<Result<SeatdClient, CliFailure>> {
  const connected = await connectFromRoot(input);
  if (connected.ok) {
    return connected;
  }
  return err(cliFailureOf(connected.error));
}
