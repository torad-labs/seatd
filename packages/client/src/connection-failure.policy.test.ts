import { describe, expect, test } from "bun:test";
import { describeConnectionFailure } from "./connection-failure.policy.ts";

/*
 * What a program says, in one line, when it could not connect to the daemon. `seatd-pipe` logs this line and runs
 * without a seat, and `seatd` puts the same words under its exit code, so a person reads one sentence whichever
 * program met the failure. The token is never part of it.
 */

describe("the one line a program says when its token stops it", () => {
  test("a missing token suggests starting the daemon, but a read failure gives its cause", () => {
    const tokenPath = "/r/host.token";
    expect(describeConnectionFailure({ kind: "noToken", tokenPath })).toBe(
      "no host token at /r/host.token; is the daemon running?",
    );
    expect(
      describeConnectionFailure({ kind: "tokenUnreadable", tokenPath, cause: "permission denied" }),
    ).toBe("the host token at /r/host.token cannot be read: permission denied");
  });

  test("conflicting setting names are both reported without their values", () => {
    expect(
      describeConnectionFailure({
        kind: "root",
        refusal: { kind: "conflict", conflict: { names: ["SEATD_ROOT", "TORAD_FLEET_ROOT"] } },
      }),
    ).toBe(
      "SEATD_ROOT and TORAD_FLEET_ROOT name one setting and hold different values: unset one, or set both alike",
    );
    const names = "SEATD_SEAT_TOKEN and TORAD_SEAT_TOKEN name one setting and hold different values";
    expect(
      describeConnectionFailure({
        kind: "nameConflict",
        conflict: { names: ["SEATD_SEAT_TOKEN", "TORAD_SEAT_TOKEN"] },
      }),
    ).toBe(`${names}: unset one, or set both alike`);
  });
});

describe("the one line a program says when the root or the daemon stops it", () => {
  test("an absent root lists its sources; a relative one names the rejected value", () => {
    expect(describeConnectionFailure({ kind: "root", refusal: { kind: "noHome" } })).toContain(
      "--root, SEATD_ROOT and HOME are all unset",
    );
    expect(
      describeConnectionFailure({
        kind: "root",
        refusal: { kind: "relativeRoot", name: "TORAD_FLEET_ROOT", value: "rel" },
      }),
    ).toBe("TORAD_FLEET_ROOT must be an absolute path (got 'rel')");
  });

  test("a daemon that refuses, or a socket that will not open, is said in the client's own reason", () => {
    expect(
      describeConnectionFailure({
        kind: "client",
        failure: {
          kind: "refused",
          error: "PRINCIPAL_DENIED",
          reason: "the token is not one the daemon gave",
        },
      }),
    ).toBe("the token is not one the daemon gave");
    expect(
      describeConnectionFailure({
        kind: "client",
        failure: { kind: "transport", reason: "connect ENOENT /r/seatd.sock" },
      }),
    ).toBe("connect ENOENT /r/seatd.sock");
  });
});
