import { describe, expect, test } from "bun:test";
import {
  EXIT_CODE,
  failureOf,
  nameConflictFailure,
  noTokenFailure,
  rootFailureOf,
  tokenUnreadableFailure,
} from "./exit-codes.policy.ts";

/** What the CLI exits with for a seat or a message the daemon does not know, as a script reads it. */
const UNKNOWN_EXIT_CODE = 3;

describe("exit codes for a failed call", () => {
  test("an unknown seat is 3", () => {
    expect(failureOf({ kind: "refused", error: "UNKNOWN_SEAT", reason: "no seat nope" })).toEqual({
      exitCode: EXIT_CODE.unknown,
      error: "UNKNOWN_SEAT",
      reason: "no seat nope",
    });
  });

  test("an unknown message id, which the daemon answers as BACKEND_DENIED, is 3 too", () => {
    expect(
      failureOf({ kind: "refused", error: "BACKEND_DENIED", reason: "unknown message id" }).exitCode,
    ).toBe(UNKNOWN_EXIT_CODE);
  });

  test("every other refusal is 4, and keeps the daemon's code and reason verbatim", () => {
    for (const error of ["PRINCIPAL_DENIED", "BACKEND_DENIED", "MALFORMED", "SPAWN_FAILED"] as const) {
      expect(failureOf({ kind: "refused", error, reason: "because" })).toEqual({
        exitCode: 4,
        error,
        reason: "because",
      });
    }
  });

  test("a refusal whose code this build does not know is 4, as a refusal that is not a missing seat is, with the reason untouched", () => {
    expect(failureOf({ kind: "refused", error: "unknown", reason: "slow down" })).toEqual({
      exitCode: 4,
      error: "unknown",
      reason: "slow down",
    });
    // The reason of a missing message id is only read under the code that carries it.
    expect(failureOf({ kind: "refused", error: "unknown", reason: "unknown message id m-1" }).exitCode).toBe(
      EXIT_CODE.refused,
    );
  });

  test("a connection that failed or closed is 4, unreachable; a reply it could not read is 4, protocol", () => {
    expect(failureOf({ kind: "transport", reason: "Failed to connect" })).toEqual({
      exitCode: 4,
      error: "UNREACHABLE",
      reason: "Failed to connect",
    });
    expect(failureOf({ kind: "closed", reason: "the connection is closed" }).error).toBe("UNREACHABLE");
    expect(failureOf({ kind: "protocol", reason: "malformed" })).toMatchObject({
      exitCode: 4,
      error: "PROTOCOL",
    });
  });
});

describe("exit codes for a token that is not there and one that cannot be read", () => {
  test("both are 4, and they are told apart by their code and their words", () => {
    const missing = noTokenFailure("/r/host.token");
    const unreadable = tokenUnreadableFailure({
      tokenPath: "/r/host.token",
      cause: "EACCES: permission denied",
    });

    expect(missing).toEqual({
      exitCode: 4,
      error: "NO_TOKEN",
      reason: "no host token at /r/host.token; is the daemon running?",
    });
    expect(unreadable).toEqual({
      exitCode: 4,
      error: "TOKEN_UNREADABLE",
      reason: "the host token at /r/host.token cannot be read: EACCES: permission denied",
    });
  });
});

describe("exit codes for a root that cannot be placed and two names that disagree", () => {
  test("both are 4: a conflict is NAME_CONFLICT naming both variables, anything else NO_ROOT", () => {
    expect(nameConflictFailure({ names: ["SEATD_SEAT_TOKEN", "TORAD_SEAT_TOKEN"] })).toEqual({
      exitCode: 4,
      error: "NAME_CONFLICT",
      reason:
        "SEATD_SEAT_TOKEN and TORAD_SEAT_TOKEN name one setting and hold different values: unset one, or set both alike",
    });
    expect(
      rootFailureOf({ kind: "conflict", conflict: { names: ["SEATD_ROOT", "TORAD_FLEET_ROOT"] } }),
    ).toMatchObject({
      exitCode: 4,
      error: "NAME_CONFLICT",
    });
    expect(rootFailureOf({ kind: "noHome" })).toEqual({
      exitCode: 4,
      error: "NO_ROOT",
      reason: "the daemon root cannot be placed: --root, SEATD_ROOT and HOME are all unset",
    });
    expect(rootFailureOf({ kind: "relativeRoot", name: "TORAD_FLEET_ROOT", value: "rel" })).toEqual({
      exitCode: 4,
      error: "NO_ROOT",
      reason: "TORAD_FLEET_ROOT must be an absolute path (got 'rel')",
    });
    expect(
      rootFailureOf({
        kind: "unreadableProof",
        path: "/h/.torad/host.token",
        reason: "EACCES: permission denied",
      }),
    ).toEqual({
      exitCode: 4,
      error: "NO_ROOT",
      reason:
        "the daemon root cannot be placed: /h/.torad/host.token cannot be looked at (EACCES: permission denied)",
    });
  });
});
