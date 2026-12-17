import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  configuredEnvDenylistOf,
  envDenylistOf,
  execPolicyOf,
  isDenied,
  isDenylistPatternCovered,
  isInSeatdNamespace,
  isSeatdAuthorityKey,
  isSeatdOwnKey,
  isSeatIdentityKey,
  seatOf,
  withoutSeatdOwn,
} from "./seatd-environment.ts";
import { SEATD_VARIABLE } from "./seatd-variables.ts";
import type { Environment } from "./variable-names.ts";

/*
 * seatd's environment contract, the one every process applies: the names a seat's identity is set under, the keys no
 * caller hands a seat, the keys no program a client starts inherits, and the denylist of loader variables. The names
 * are written out here, apart from the table, so a change to a name is a change this test sees.
 */

function envOf(...pairs: ReadonlyArray<readonly [string, string]>): Environment {
  return Object.fromEntries(pairs);
}

const IDENTITY = [
  "SEATD_SEAT",
  "TORAD_SEAT",
  "SEATD_SEAT_TOKEN",
  "TORAD_SEAT_TOKEN",
  "SEATD_SEAT_MODEL",
  "TORAD_SEAT_MODEL",
];
const LOADERS = ["LD_*", "DYLD_*", "BASH_FUNC_*"];
const INTERPRETERS = ["NODE_OPTIONS", "BUN_OPTIONS", "PYTHONPATH", "PYTHONSTARTUP", "RUBYOPT", "PERL5OPT"];
const EVERY_NAME = Object.values(SEATD_VARIABLE).flatMap((variable) => [
  variable.current,
  ...variable.former,
]);

describe("the table of names", () => {
  test("names every variable once, under seatd's namespace, with no name shared by two variables", () => {
    expect(new Set(EVERY_NAME).size).toBe(EVERY_NAME.length);
    expect(EVERY_NAME.filter((name) => !isInSeatdNamespace(name))).toEqual([]);
  });

  test("every variable's current name is a SEATD_ name, and every former one a TORAD_ name", () => {
    for (const variable of Object.values(SEATD_VARIABLE)) {
      expect(variable.current.startsWith("SEATD_")).toBe(true);
      expect(variable.former.filter((name) => !name.startsWith("TORAD_"))).toEqual([]);
    }
  });
});

describe("a seat's identity and seatd's authority", () => {
  test("identity is the seat, its token and its model, under both names", () => {
    expect(IDENTITY.filter((key) => !isSeatIdentityKey(key))).toEqual([]);
    expect(["SEATD_ROOT", "TORAD_ATTACH_TOKEN", "TORAD_SEATS", "HOME"].filter(isSeatIdentityKey)).toEqual([]);
  });

  test("authority is identity, the attach token and every key of seatd's settings families, under every name", () => {
    const authority = [
      ...IDENTITY,
      "SEATD_ATTACH_TOKEN",
      "TORAD_ATTACH_TOKEN",
      "SEATD_ROLE_TOKEN",
      "SEATD_TOKEN",
      "TORAD_SEATD_TOKEN",
      "SEATD_ROOT",
      "SEATD_ANYTHING_NEW",
      "TORAD_FLEET_ROOT",
      "TORAD_SEATD_MAX_SEATS",
      "TORAD_SEAT_MEMORY_MAX",
    ];
    expect(authority.filter((key) => !isSeatdAuthorityKey(key))).toEqual([]);
  });

  test("the daemon keeps what is no authority of seatd's: the attach client's settings by their former names, others", () => {
    const kept = [
      "TORAD_ATTACH_PREFIX",
      "TORAD_ATTACH_SIZE_FILE",
      "TORAD_ROLE_TOKEN",
      "TORAD_SEATS_X",
      "TORAD_RUN",
      "HOME",
    ];
    expect(kept.filter(isSeatdAuthorityKey)).toEqual([]);
  });
});

describe("what a program a client starts never inherits", () => {
  test("what a client's program never inherits is the authority and every former seat and attach name", () => {
    const withheld = [
      "TORAD_ATTACH_PREFIX",
      "TORAD_ATTACH_SIZE_FILE",
      "SEATD_ATTACH_PREFIX",
      "SEATD_ATTACH_SIZE_FILE",
      // Names seatd never defined, in the families a client has always withheld.
      "TORAD_SEATS_X",
      "TORAD_ATTACH_X",
    ];
    expect(withheld.filter((key) => !isSeatdOwnKey(key))).toEqual([]);
    // The role token's former name, which a program in a seat may read, and names outside the families.
    expect(["TORAD_ROLE_TOKEN", "TORAD_RUN", "TORAD_ROLES", "HOME"].filter(isSeatdOwnKey)).toEqual([]);
  });

  test("a client's program never inherits a key the daemon would keep from a seat as authority", () => {
    const keys = fc.oneof(
      fc.constantFrom(...EVERY_NAME, "HOME", "PATH"),
      fc
        .tuple(fc.constantFrom("SEATD_", "TORAD_", "TORAD_SEAT", "TORAD_ATTACH_", ""), fc.string())
        .map(([prefix, rest]) => `${prefix}${rest}`),
    );
    fc.assert(
      fc.property(keys.filter(isSeatdAuthorityKey), (key) => {
        expect(isSeatdOwnKey(key)).toBe(true);
      }),
    );
  });

  test("the environment without seatd's own variables keeps everything else as given", () => {
    const env = envOf(
      ["HOME", "/home/user"],
      ["TORAD_SEAT", "outer"],
      ["TORAD_ATTACH_PREFIX", "^B"],
      ["KEEP", ""],
    );
    expect(withoutSeatdOwn(env)).toEqual(
      Object.fromEntries([
        ["HOME", "/home/user"],
        ["KEEP", ""],
      ]),
    );
  });
});

describe("the seat a process runs in", () => {
  test("is the seatd name's value, else the former name's; set means present, an empty value included", () => {
    expect(seatOf(envOf(["SEATD_SEAT", "a"], ["TORAD_SEAT", "b"]))).toBe("a");
    expect(seatOf(envOf(["TORAD_SEAT", "b"]))).toBe("b");
    expect(seatOf(envOf(["SEATD_SEAT", ""]))).toBe("");
    expect(seatOf(envOf(["HOME", "/home/user"]))).toBeUndefined();
  });
});

describe("the environment denylist", () => {
  test("unset is the loader variables, and under the profiles policy the interpreter preload variables too", () => {
    expect(envDenylistOf(envOf())).toEqual({ ok: true, value: LOADERS });
    expect(envDenylistOf(envOf(["SEATD_EXEC_POLICY", "  "]))).toEqual({ ok: true, value: LOADERS });
    expect(envDenylistOf(envOf(["SEATD_EXEC_POLICY", "profiles"]))).toEqual({
      ok: true,
      value: [...LOADERS, ...INTERPRETERS],
    });
  });

  test("an operator's JSON list replaces the default, whatever the policy", () => {
    const configured = envOf(["SEATD_ENV_DENYLIST", ' ["CUSTOM_*"] '], ["SEATD_EXEC_POLICY", "profiles"]);
    expect(envDenylistOf(configured)).toEqual({ ok: true, value: ["CUSTOM_*"] });
    expect(envDenylistOf(envOf(["SEATD_ENV_DENYLIST", "[]"]))).toEqual({ ok: true, value: [] });
  });

  test("the operator's own list alone is read apart from the policy: unset is none, under profiles too", () => {
    const configured = envOf(["SEATD_ENV_DENYLIST", '["CUSTOM_*"]'], ["SEATD_EXEC_POLICY", "profiles"]);
    expect(configuredEnvDenylistOf(configured)).toEqual({ ok: true, value: ["CUSTOM_*"] });
    expect(configuredEnvDenylistOf(envOf(["SEATD_EXEC_POLICY", "profiles"]))).toEqual({
      ok: true,
      value: undefined,
    });
    expect(configuredEnvDenylistOf(envOf(["SEATD_ENV_DENYLIST", "not json"])).ok).toBe(false);
  });

  test("a value that is no JSON list of strings, or an unknown policy, is refused naming its variable", () => {
    const refusals = ["not json", "{}", '["LD_*", 1]'].map(
      (raw) => envDenylistOf(envOf(["SEATD_ENV_DENYLIST", raw])).ok,
    );
    expect(refusals).toEqual([false, false, false]);
    expect(envDenylistOf(envOf(["SEATD_ENV_DENYLIST", "not json"]))).toEqual({
      ok: false,
      error: "SEATD_ENV_DENYLIST must be a JSON array of variable names or prefix* patterns",
    });
    expect(execPolicyOf(envOf(["SEATD_EXEC_POLICY", "strict"]))).toEqual({
      ok: false,
      error: "SEATD_EXEC_POLICY must be any or profiles",
    });
    expect(envDenylistOf(envOf(["SEATD_EXEC_POLICY", "strict"])).ok).toBe(false);
  });
});

describe("the denylist's patterns", () => {
  test("a prefix pattern refuses every key it starts, any other pattern one key", () => {
    expect(isDenied("LD_PRELOAD", LOADERS)).toBe(true);
    expect(isDenied("BASH_FUNC_x%%", LOADERS)).toBe(true);
    expect(isDenied("OLD_PRELOAD", LOADERS)).toBe(false);
    expect(isDenied("NODE_OPTIONS", ["NODE_OPTIONS"])).toBe(true);
    expect(isDenied("NODE_OPTIONS_X", ["NODE_OPTIONS"])).toBe(false);
  });

  test("a pattern is covered only by entries refusing every key it refuses", () => {
    expect(isDenylistPatternCovered("LD_*", ["*"])).toBe(true);
    expect(isDenylistPatternCovered("LD_*", ["L*"])).toBe(true);
    expect(isDenylistPatternCovered("LD_*", ["LD_PRELOAD", "LD_LIBRARY_PATH"])).toBe(false);
    expect(isDenylistPatternCovered("LD_PRELOAD", ["LD_*"])).toBe(true);
  });
});
