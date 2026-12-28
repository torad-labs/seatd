import type { ClientFailure } from "@seatd/client/client-failure";
import { noTokenReason, rootRefusalReason, tokenUnreadableReason } from "@seatd/client/connection-failure";
import type { RootRefusal } from "@seatd/protocol/root-folder";
import type { SeatEnd } from "@seatd/protocol/seat-end";
import { describeVariableConflict, type VariableConflict } from "@seatd/protocol/variable-names";

/** The reason `deliveryStatus` gives for a message id the outbox never issued (§3.4). */
const UNKNOWN_MESSAGE_REASON = "unknown message id";

/**
 * The exit codes of `seatd <command>` (docs/cli-reference.md §7). Attach keeps its own: 0 detached,
 * 1 the connection was lost, 2 bad invocation.
 */
export const EXIT_CODE = {
  ok: 0,
  /** The command line was wrong. Usage went to stderr and nothing was sent. */
  usage: 2,
  /** The daemon has no such seat, or no such message. */
  unknown: 3,
  /**
   * Refused, or the daemon could not be reached: no root, no token, a token that cannot be read, two
   * names of one setting set to different values, a refused token, a closed socket.
   * Also a `recover` in which any seat failed, however many others were brought back.
   */
  refused: 4,
  /**
   * The outcome the command waited for did not come: `sendMessage --wait` ended with the message failed,
   * unverifiable or unsettled, `wait` timed out (WAIT_TIMEOUT), or `submit-draft` did not see the draft
   * submitted, or its look found none.
   */
  deliveryFailed: 5,
  /**
   * An inbox message was handed over and seatd cannot tell whether the seat's program read it: `inbox send` or
   * `inbox status` ended on an `uncertain` receipt. seatd does not send it again by itself, so the message says
   * so and names the command that does (`inbox-outcome.policy.ts`).
   */
  maybeUnread: 6,
} as const;

/**
 * Why a command did not do what it was asked, in the words a script and a person both read. `error` is
 * the daemon's own code when the daemon refused. The rest are named here, in capitals like the daemon's:
 * `USAGE`, `NO_ROOT`, `NO_TOKEN`, `TOKEN_UNREADABLE`, `NAME_CONFLICT`, `UNREACHABLE`, `PROTOCOL`,
 * `DELIVERY_FAILED`, `DELIVERY_UNVERIFIABLE`, `DELIVERY_UNSETTLED` and `DOCTOR_FAILED`.
 */
export interface CliFailure {
  readonly exitCode: number;
  readonly error: string;
  readonly reason: string;
  /** What to do next, a line of its own under the refusal and a `hint` field under `--json`. */
  readonly hint?: string | undefined;
  /** How the seat a refusal names last ended, when the daemon sent it: `exitCode`, `signal`, `end` and `endedAt` under `--json`. */
  readonly ended?: SeatEnd | undefined;
}

/**
 * The exit code and the words for a call that did not return a result. An unknown seat is 3, and so is
 * an unknown message id, which the daemon answers as BACKEND_DENIED with that reason. Every other
 * refusal, and every failure of the connection itself, is 4. A refusal whose code this build does not know
 * is `unknown` and is 4 too: the nearest known case is a refusal that is not a missing seat.
 */
export function failureOf(failure: ClientFailure): CliFailure {
  switch (failure.kind) {
    case "refused": {
      const isUnknown =
        failure.error === "UNKNOWN_SEAT" ||
        (failure.error === "BACKEND_DENIED" && failure.reason.startsWith(UNKNOWN_MESSAGE_REASON));
      if (isUnknown) {
        return {
          exitCode: EXIT_CODE.unknown,
          error: failure.error,
          reason: failure.reason,
          ended: failure.ended,
        };
      }
      return {
        exitCode: EXIT_CODE.refused,
        error: failure.error,
        reason: failure.reason,
        ended: failure.ended,
      };
    }
    case "protocol":
      return { exitCode: EXIT_CODE.refused, error: "PROTOCOL", reason: failure.reason };
    default:
      return { exitCode: EXIT_CODE.refused, error: "UNREACHABLE", reason: failure.reason };
  }
}

export function usageFailure(reason: string): CliFailure {
  return { exitCode: EXIT_CODE.usage, error: "USAGE", reason };
}

/**
 * Two names of one setting hold different values (docs/cli-reference.md section 2). The reason names both and
 * neither value, since the setting may be a token.
 */
export function nameConflictFailure(conflict: VariableConflict): CliFailure {
  return { exitCode: EXIT_CODE.refused, error: "NAME_CONFLICT", reason: describeVariableConflict(conflict) };
}

/**
 * Why a command that takes `--root` cannot place the daemon's root: two root variables that disagree are
 * `NAME_CONFLICT`, anything else `NO_ROOT`, with what to fix.
 */
export function rootFailureOf(refusal: RootRefusal): CliFailure {
  if (refusal.kind === "conflict") {
    return nameConflictFailure(refusal.conflict);
  }
  return { exitCode: EXIT_CODE.refused, error: "NO_ROOT", reason: rootRefusalReason(refusal) };
}

/** The token file is not there. Only a missing file is this: a file that cannot be read is `TOKEN_UNREADABLE`. */
export function noTokenFailure(tokenPath: string): CliFailure {
  return { exitCode: EXIT_CODE.refused, error: "NO_TOKEN", reason: noTokenReason(tokenPath) };
}

/** The token file is there but cannot be read, or has nothing in it. `cause` is why, never the token. */
export function tokenUnreadableFailure(input: {
  readonly tokenPath: string;
  readonly cause: string;
}): CliFailure {
  return { exitCode: EXIT_CODE.refused, error: "TOKEN_UNREADABLE", reason: tokenUnreadableReason(input) };
}
