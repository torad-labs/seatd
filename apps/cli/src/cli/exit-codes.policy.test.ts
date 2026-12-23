import { describe, expect, test } from "bun:test";
import { failureOf, rootFailureOf } from "./exit-codes.policy.ts";

const UNKNOWN = 3;
const REFUSED = 4;

describe("exit codes for a failed call", () => {
  test("only a missing seat or a missing message under BACKEND_DENIED exits 3", () => {
    const reason = "unknown message id m-1";
    for (const [error, exitCode] of [
      ["BACKEND_DENIED", UNKNOWN],
      ["UNKNOWN_SEAT", UNKNOWN],
      ["PRINCIPAL_DENIED", REFUSED],
      ["MALFORMED", REFUSED],
      ["SPAWN_FAILED", REFUSED],
      ["unknown", REFUSED],
    ] as const) {
      expect(failureOf({ kind: "refused", error, reason }), error).toEqual({
        exitCode,
        error,
        reason,
      });
    }
    expect(failureOf({ kind: "refused", error: "BACKEND_DENIED", reason: "busy" })).toEqual({
      exitCode: 4,
      error: "BACKEND_DENIED",
      reason: "busy",
    });
  });
});

describe("exit codes for a root that cannot be placed", () => {
  test("a root conflict names both settings instead of blaming a missing or unusable root", () => {
    expect(
      rootFailureOf({ kind: "conflict", conflict: { names: ["SEATD_ROOT", "TORAD_FLEET_ROOT"] } }),
    ).toEqual({
      exitCode: 4,
      error: "NAME_CONFLICT",
      reason:
        "SEATD_ROOT and TORAD_FLEET_ROOT name one setting and hold different values: unset one, or set both alike",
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
