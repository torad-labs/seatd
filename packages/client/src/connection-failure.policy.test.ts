import { describe, expect, test } from "bun:test";
import { describeConnectionFailure } from "./connection-failure.policy.ts";

/*
 * What a program says, in one line, when it could not connect to the daemon. `seatd-pipe` logs this line and runs
 * without a seat, and `seatd` puts the same words under its exit code, so a person reads one sentence whichever
 * program met the failure. The token is never part of it.
 */

describe("the one line a program says when its token stops it", () => {
  test("a token file that is not there names the file and asks whether the daemon is running", () => {
    expect(describeConnectionFailure({ kind: "noToken", tokenPath: "/r/host.token" })).toBe(
      "no host token at /r/host.token; is the daemon running?",
    );
  });

  test("a token file that cannot be read names the file and the cause", () => {
    expect(
      describeConnectionFailure({
        kind: "tokenUnreadable",
        tokenPath: "/r/host.token",
        cause: "EACCES: permission denied",
      }),
    ).toBe("the host token at /r/host.token cannot be read: EACCES: permission denied");
  });

  test("two names of one setting that disagree are both named, and neither value", () => {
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
  test("a root that cannot be placed says what to set, or which two variables disagree", () => {
    expect(describeConnectionFailure({ kind: "root", refusal: { kind: "noHome" } })).toBe(
      "the daemon root cannot be placed: --root, SEATD_ROOT and HOME are all unset",
    );
    expect(
      describeConnectionFailure({
        kind: "root",
        refusal: { kind: "relativeRoot", name: "TORAD_FLEET_ROOT", value: "rel" },
      }),
    ).toBe("TORAD_FLEET_ROOT must be an absolute path (got 'rel')");
    expect(
      describeConnectionFailure({
        kind: "root",
        refusal: { kind: "conflict", conflict: { names: ["SEATD_ROOT", "TORAD_FLEET_ROOT"] } },
      }),
    ).toBe(
      "SEATD_ROOT and TORAD_FLEET_ROOT name one setting and hold different values: unset one, or set both alike",
    );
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
