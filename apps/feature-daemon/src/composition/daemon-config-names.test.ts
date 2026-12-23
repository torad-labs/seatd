import { describe, expect, test } from "bun:test";
import { absolute, type EnvEntry, load, refusalOf } from "./_daemon-config-rig.ts";
import { NAMED_SETTINGS } from "./_daemon-config-settings.ts";

interface RefusalRow {
  readonly raw: string;
  readonly message: string;
}

const OTHER_EXTENSION_REFUSALS: readonly RefusalRow[] = [
  {
    raw: "rewards",
    message:
      "TORAD_SEATD_EXTENSIONS names 'rewards', but extensions are built in, not configured by name (got 'rewards')",
  },
  {
    raw: "rewards,claims",
    message:
      "TORAD_SEATD_EXTENSIONS names 'rewards', but extensions are built in, not configured by name (got 'rewards,claims')",
  },
  {
    raw: ",claims",
    message:
      "TORAD_SEATD_EXTENSIONS names '', but extensions are built in, not configured by name (got ',claims')",
  },
  {
    raw: "Claims",
    message:
      "TORAD_SEATD_EXTENSIONS names 'Claims', but extensions are built in, not configured by name (got 'Claims')",
  },
];

const ROLE_REFUSALS: readonly RefusalRow[] = [
  {
    raw: "gym,Orchestrator",
    message:
      "TORAD_SEATD_ROLES names 'Orchestrator', which is not a role name: a role name is a lowercase letter, then up to 31 lowercase letters, digits and - (got 'gym,Orchestrator')",
  },
  {
    raw: "gym,",
    message:
      "TORAD_SEATD_ROLES names '', which is not a role name: a role name is a lowercase letter, then up to 31 lowercase letters, digits and - (got 'gym,')",
  },
  {
    raw: "host",
    message:
      "TORAD_SEATD_ROLES names 'host', which is not a role name: host, seat and attach already name principals (got 'host')",
  },
  {
    raw: "gym,orchestrator,gym",
    message: "TORAD_SEATD_ROLES names 'gym' twice (got 'gym,orchestrator,gym')",
  },
];

test("blank extension and role settings leave a default daemon with no roles", () => {
  const defaults = load();
  const blank = load(["HOME", "/home/tester"], ["SEATD_EXTENSIONS", "  "], ["TORAD_SEATD_ROLES", "  "]);
  expect(defaults.rootDir).toBe(absolute("/home/tester/.local/state/seatd"));
  expect(defaults.roles).toEqual([]);
  expect(blank.rootDir).toBe(defaults.rootDir);
  expect(blank.roles).toEqual(defaults.roles);
});

describe("configured extensions", () => {
  test("naming claims stops the daemon, saying claims moved to the gym, under the name it was set by", () => {
    for (const variable of ["SEATD_EXTENSIONS", "TORAD_SEATD_EXTENSIONS"]) {
      for (const raw of ["claims", " claims ", "claims,rewards"]) {
        expect(refusalOf(["HOME", "/h"], [variable, raw])).toBe(
          `${variable} names 'claims', which seatd no longer runs: claims moved to the gym, which asks seatd whose token a claim carries through identify; unset ${variable} (got '${raw.trim()}')`,
        );
      }
    }
  });

  test("extensions are compiled in, not selected by environment", () => {
    for (const row of OTHER_EXTENSION_REFUSALS) {
      expect(refusalOf(["HOME", "/h"], ["TORAD_SEATD_EXTENSIONS", row.raw])).toBe(row.message);
    }
  });

  test("its two names set to different values stop the daemon as any setting's do", () => {
    expect(
      refusalOf(["HOME", "/h"], ["SEATD_EXTENSIONS", "claims"], ["TORAD_SEATD_EXTENSIONS", "rewards"]),
    ).toBe(
      "SEATD_EXTENSIONS and TORAD_SEATD_EXTENSIONS name one setting and hold different values: unset one, or set both alike",
    );
  });
});

describe("configured roles", () => {
  test("names separated by commas become the roles, in the order given", () => {
    const config = load(["HOME", "/h"], ["TORAD_SEATD_ROLES", "orchestrator, gym,eval-2"]);
    expect<readonly string[]>(config.roles).toEqual(["orchestrator", "gym", "eval-2"]);
  });

  test("a value that breaks a role name's rule stops the daemon, naming the entry and why", () => {
    for (const row of ROLE_REFUSALS) {
      expect(() => load(["HOME", "/h"], ["TORAD_SEATD_ROLES", row.raw])).toThrow(row.message);
    }
  });
});

describe("seatd's own names", () => {
  test("renaming all settings together or keeping both spellings preserves the whole configuration", () => {
    const current = NAMED_SETTINGS.map((row): EnvEntry => [row.current, row.given]);
    const former = NAMED_SETTINGS.map((row): EnvEntry => [row.former, ` ${row.given} `]);
    const expected = Object.fromEntries(NAMED_SETTINGS.map((row) => [row.current, row.expected]));
    for (const entries of [current, former, [...current, ...former]]) {
      const loaded = load(["HOME", "/h"], ...entries);
      expect(Object.fromEntries(NAMED_SETTINGS.map((row) => [row.current, row.seen(loaded)]))).toEqual(
        expected,
      );
    }
  });

  test("a conflicting alias is refused even among matching pairs, without disclosing either value", () => {
    const current = NAMED_SETTINGS.map((row): EnvEntry => [row.current, row.given]);
    const former = NAMED_SETTINGS.map((row): EnvEntry => [row.former, row.given]);
    for (const [index, row] of NAMED_SETTINGS.entries()) {
      former[index] = [row.former, row.other];
      expect(refusalOf(["HOME", "/h"], ...current, ...former)).toBe(
        `${row.current} and ${row.former} name one setting and hold different values: unset one, or set both alike`,
      );
      former[index] = [row.former, row.given];
    }
  });

  test("each invalid setting reports the supplied spelling with the same diagnostic", () => {
    const invalid = NAMED_SETTINGS.filter((entry) => entry.refused !== undefined);
    expect(invalid.length).toBeGreaterThan(0);
    for (const row of invalid) {
      const current = refusalOf(["HOME", "/h"], [row.current, row.refused]);
      const former = refusalOf(["HOME", "/h"], [row.former, row.refused]);
      expect(current).toStartWith(`${row.current} `);
      expect(former).toBe(current.replace(row.current, row.former));
    }
  });
});
