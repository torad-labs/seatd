import { describeRootRefusal, type RootRefusal } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { describeVariableConflict, type VariableConflict } from "@seatd/protocol/variable-names";
import type { ClientFailure } from "./client-failure.ts";

/** A token file that is there but cannot be read, or has nothing in it. `cause` is why, never the token. */
interface TokenUnreadable {
  readonly tokenPath: string;
  readonly cause: string;
}

/**
 * Why no client could be made for the daemon a root names, before any verb was called: the root could not be placed,
 * two names of one setting hold different values, the token file is not there, it is there but cannot be read, or
 * the connection itself failed. Each program that connects turns it into its own words and exit: `seatd` into an
 * exit code and a hint, `seatd-pipe` into the one line it logs before it runs without a seat.
 */
type ConnectionFailure =
  | { readonly kind: "root"; readonly refusal: RootRefusal }
  | { readonly kind: "nameConflict"; readonly conflict: VariableConflict }
  | { readonly kind: "noToken"; readonly tokenPath: string }
  | ({ readonly kind: "tokenUnreadable" } & TokenUnreadable)
  | { readonly kind: "client"; readonly failure: ClientFailure };

/** Why the daemon's root cannot be placed, with what to fix. Two root variables that disagree name both. */
function rootRefusalReason(refusal: RootRefusal): string {
  switch (refusal.kind) {
    case "conflict":
      return describeVariableConflict(refusal.conflict);
    case "noHome":
      return `the daemon root cannot be placed: --root, ${SEATD_VARIABLE.root.current} and HOME are all unset`;
    default:
      return describeRootRefusal(refusal);
  }
}

/** The token file is not there. Only a missing file is this: a file that cannot be read is unreadable. */
function noTokenReason(tokenPath: string): string {
  return `no host token at ${tokenPath}; is the daemon running?`;
}

/** The token file is there but cannot be read, or has nothing in it: where it is and why, never the token. */
function tokenUnreadableReason(input: TokenUnreadable): string {
  return `the host token at ${input.tokenPath} cannot be read: ${input.cause}`;
}

/** What stopped the connection, in one line, in the words every program that connects says it in. */
function describeConnectionFailure(failure: ConnectionFailure): string {
  switch (failure.kind) {
    case "root":
      return rootRefusalReason(failure.refusal);
    case "nameConflict":
      return describeVariableConflict(failure.conflict);
    case "noToken":
      return noTokenReason(failure.tokenPath);
    case "tokenUnreadable":
      return tokenUnreadableReason(failure);
    default:
      return failure.failure.reason;
  }
}

export {
  type ConnectionFailure,
  describeConnectionFailure,
  noTokenReason,
  rootRefusalReason,
  type TokenUnreadable,
  tokenUnreadableReason,
};
