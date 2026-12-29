import { describe, expect, test } from "bun:test";
import type { Result } from "./protocol-result.ts";
import {
  chooseRoot,
  type DefaultRoots,
  describeRootRefusal,
  findingOfLookFailure,
  pathInRoot,
  ROOT_FILE,
  type RootRefusal,
  settleRoot,
} from "./root-folder.ts";
import type { Environment } from "./variable-names.ts";

/** An environment from name and value pairs; variable names are not camelCase, so they stay strings. */
function envOf(...pairs: ReadonlyArray<readonly [string, string]>): Environment {
  return Object.fromEntries(pairs);
}

/** What a refusal says, or `placed` for a root that was found. */
function sayingOf(result: Result<unknown, RootRefusal>): string {
  if (result.ok) {
    return "placed";
  }
  return describeRootRefusal(result.error);
}

/** The two defaults for a home and a state home, decided by the legacy root's host token. */
function defaults(legacyRoot: string, standardRoot: string): ReturnType<typeof chooseRoot> {
  return {
    ok: true,
    value: { kind: "default", legacyProof: `${legacyRoot}/host.token`, legacyRoot, standardRoot },
  };
}

describe("the root rule", () => {
  test("matching aliases name the same root even without HOME; either takes precedence over defaults", () => {
    const expected = { ok: true, value: { kind: "named", root: "/srv/x" } } as const;
    expect(chooseRoot(envOf(["SEATD_ROOT", "/srv/x"], ["TORAD_FLEET_ROOT", "/srv/x"]))).toEqual(expected);
    for (const name of ["SEATD_ROOT", "TORAD_FLEET_ROOT"]) {
      expect(chooseRoot(envOf([name, "/srv/x"], ["HOME", "/home/m"])), name).toEqual(expected);
      expect(chooseRoot(envOf([name, "relative/root"], ["HOME", "/home/m"])), name).toEqual({
        ok: false,
        error: { kind: "relativeRoot", name, value: "relative/root" },
      });
    }
  });

  test("only absolute XDG_STATE_HOME replaces the standard path and never the legacy proof", () => {
    const home = ["HOME", "/home/m"] as const;
    const normal = defaults("/home/m/.torad", "/home/m/.local/state/seatd");
    expect(chooseRoot(envOf(home, ["SEATD_ROOT", " "]))).toEqual(normal);
    expect(chooseRoot(envOf(home, ["XDG_STATE_HOME", "state"]))).toEqual(normal);
    expect(chooseRoot(envOf(home, ["XDG_STATE_HOME", "/var/state/m/"]))).toEqual(
      defaults("/home/m/.torad", "/var/state/m/seatd"),
    );
    expect(chooseRoot(envOf(["XDG_STATE_HOME", "/var/state"]))).toEqual({
      ok: false,
      error: { kind: "noHome" },
    });

    expect(chooseRoot(envOf(["HOME", "/"]))).toEqual(defaults("/.torad", "/.local/state/seatd"));
    expect(chooseRoot(envOf(["HOME", "/home/m//"]))).toEqual(chooseRoot(envOf(["HOME", "/home/m"])));
  });
});

const ROOTS: DefaultRoots = {
  kind: "default",
  legacyProof: "/home/m/.torad/host.token",
  legacyRoot: "/home/m/.torad",
  standardRoot: "/home/m/.local/state/seatd",
};

/** What a failed look at a path throws. */
function lookError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("the default root, once the proof is looked at", () => {
  test("a proof that cannot be looked at is refused with its path and reason, never guessed", () => {
    const failure = findingOfLookFailure(lookError("EACCES", "EACCES: permission denied"));
    const settled = settleRoot(ROOTS, failure);
    expect(settled).toEqual({
      ok: false,
      error: {
        kind: "unreadableProof",
        path: "/home/m/.torad/host.token",
        reason: "EACCES: permission denied",
      },
    });
    expect(sayingOf(settled)).toBe(
      "the daemon root cannot be placed: /home/m/.torad/host.token cannot be looked at (EACCES: permission denied)",
    );
  });

  test("a missing file or a path through a non-folder is no proof; any other failure leaves it open", () => {
    expect(findingOfLookFailure(lookError("ENOENT", "no such file"))).toEqual({ kind: "none" });
    expect(findingOfLookFailure(lookError("ENOTDIR", "not a directory"))).toEqual({ kind: "none" });
    expect(findingOfLookFailure(lookError("EACCES", "permission denied"))).toEqual({
      kind: "unreadable",
      reason: "permission denied",
    });
    expect(findingOfLookFailure(new Error("odd"))).toEqual({ kind: "unreadable", reason: "odd" });
  });
});

describe("a root that cannot be placed, described", () => {
  test("each refusal says what to fix", () => {
    const lines = [
      envOf(["SEATD_ROOT", "/a"], ["TORAD_FLEET_ROOT", "/b"]),
      envOf(["SEATD_ROOT", "rel"]),
      envOf(),
      envOf(["HOME", "home"]),
    ].map((env) => sayingOf(chooseRoot(env)));
    expect(lines).toEqual([
      "SEATD_ROOT and TORAD_FLEET_ROOT name one setting and hold different values: unset one, or set both alike",
      "SEATD_ROOT must be an absolute path (got 'rel')",
      "the daemon root cannot be placed: SEATD_ROOT and HOME are both unset",
      "the daemon root cannot be placed: HOME must be an absolute path (got 'home')",
    ]);
  });
});

describe("the files in a root", () => {
  test("are the socket, the database and the host token, by the names every reader uses", () => {
    expect(pathInRoot("/r", ROOT_FILE.socket)).toBe("/r/seatd.sock");
    expect(pathInRoot("/r/", ROOT_FILE.hostToken)).toBe("/r/host.token");
    expect(pathInRoot("/", ROOT_FILE.database)).toBe("/seatd.db");
  });
});
