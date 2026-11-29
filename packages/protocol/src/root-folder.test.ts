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

interface Row {
  readonly name: string;
  readonly env: Environment;
  readonly expected: ReturnType<typeof chooseRoot>;
}

/** The two defaults for a home and a state home, decided by the legacy root's host token. */
function defaults(legacyRoot: string, standardRoot: string): ReturnType<typeof chooseRoot> {
  return {
    ok: true,
    value: { kind: "default", legacyProof: `${legacyRoot}/host.token`, legacyRoot, standardRoot },
  };
}

// 18-names.md section 3.1, one row per step of the order and each way it refuses.
const rows: readonly Row[] = [
  {
    name: "SEATD_ROOT names the root",
    env: envOf(["SEATD_ROOT", "/srv/seatd"], ["HOME", "/home/m"]),
    expected: { ok: true, value: { kind: "named", root: "/srv/seatd" } },
  },
  {
    name: "the old TORAD_FLEET_ROOT still names it",
    env: envOf(["TORAD_FLEET_ROOT", "/srv/fleet"], ["HOME", "/home/m"]),
    expected: { ok: true, value: { kind: "named", root: "/srv/fleet" } },
  },
  {
    name: "both alike name it, and a named root needs no HOME",
    env: envOf(["SEATD_ROOT", "/srv/x"], ["TORAD_FLEET_ROOT", "/srv/x"]),
    expected: { ok: true, value: { kind: "named", root: "/srv/x" } },
  },
  {
    name: "both set to different roots is a conflict",
    env: envOf(["SEATD_ROOT", "/srv/a"], ["TORAD_FLEET_ROOT", "/srv/b"], ["HOME", "/home/m"]),
    expected: {
      ok: false,
      error: { kind: "conflict", conflict: { names: ["SEATD_ROOT", "TORAD_FLEET_ROOT"] } },
    },
  },
  {
    name: "a relative named root is refused, under the name it was set by",
    env: envOf(["TORAD_FLEET_ROOT", "relative/root"], ["HOME", "/home/m"]),
    expected: {
      ok: false,
      error: { kind: "relativeRoot", name: "TORAD_FLEET_ROOT", value: "relative/root" },
    },
  },
  {
    name: "a blank named root is no root, so the defaults decide",
    env: envOf(["SEATD_ROOT", " "], ["HOME", "/home/m"]),
    expected: defaults("/home/m/.torad", "/home/m/.local/state/seatd"),
  },
  {
    name: "without XDG_STATE_HOME the standard root is under ~/.local/state",
    env: envOf(["HOME", "/home/m"]),
    expected: defaults("/home/m/.torad", "/home/m/.local/state/seatd"),
  },
  {
    name: "an absolute XDG_STATE_HOME holds the standard root",
    env: envOf(["HOME", "/home/m"], ["XDG_STATE_HOME", "/var/state/m/"]),
    expected: defaults("/home/m/.torad", "/var/state/m/seatd"),
  },
  {
    name: "a relative XDG_STATE_HOME is ignored, as the specification says",
    env: envOf(["HOME", "/home/m"], ["XDG_STATE_HOME", "state"]),
    expected: defaults("/home/m/.torad", "/home/m/.local/state/seatd"),
  },
  {
    name: "trailing slashes on HOME are dropped, and a HOME of / still places both",
    env: envOf(["HOME", "/"]),
    expected: defaults("/.torad", "/.local/state/seatd"),
  },
  {
    name: "a home with a trailing slash places the same roots as one without",
    env: envOf(["HOME", "/home/m//"]),
    expected: defaults("/home/m/.torad", "/home/m/.local/state/seatd"),
  },
  {
    name: "without a named root, HOME must be set, even with XDG_STATE_HOME",
    env: envOf(["XDG_STATE_HOME", "/var/state"]),
    expected: { ok: false, error: { kind: "noHome" } },
  },
  {
    name: "a relative HOME is refused",
    env: envOf(["HOME", "home/m"]),
    expected: { ok: false, error: { kind: "relativeHome", value: "home/m" } },
  },
];

describe("the root rule", () => {
  test.each(rows)("$name", (row) => {
    expect(chooseRoot(row.env)).toEqual(row.expected);
  });
});

const ROOTS: DefaultRoots = {
  kind: "default",
  legacyProof: "/home/m/.torad/host.token",
  legacyRoot: "/home/m/.torad",
  standardRoot: "/home/m/.local/state/seatd",
};

describe("the default root, once the proof is looked at", () => {
  test("a host token in ~/.torad keeps the daemon there", () => {
    expect(settleRoot(ROOTS, { kind: "file" })).toEqual({ ok: true, value: "/home/m/.torad" });
  });

  test("no proof sends it to the standard root", () => {
    expect(settleRoot(ROOTS, { kind: "none" })).toEqual({ ok: true, value: "/home/m/.local/state/seatd" });
  });

  test("a proof that cannot be looked at is refused with its path and reason, never guessed", () => {
    const settled = settleRoot(ROOTS, { kind: "unreadable", reason: "EACCES: permission denied" });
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
    expect(findingOfLookFailure("ENOENT", "no such file")).toEqual({ kind: "none" });
    expect(findingOfLookFailure("ENOTDIR", "not a directory")).toEqual({ kind: "none" });
    expect(findingOfLookFailure("EACCES", "permission denied")).toEqual({
      kind: "unreadable",
      reason: "permission denied",
    });
    expect(findingOfLookFailure(undefined, "odd")).toEqual({ kind: "unreadable", reason: "odd" });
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
    expect(ROOT_FILE).toEqual({ socket: "seatd.sock", database: "seatd.db", hostToken: "host.token" });
    expect(pathInRoot("/r", ROOT_FILE.socket)).toBe("/r/seatd.sock");
    expect(pathInRoot("/r/", ROOT_FILE.hostToken)).toBe("/r/host.token");
    expect(pathInRoot("/", ROOT_FILE.database)).toBe("/seatd.db");
  });
});
