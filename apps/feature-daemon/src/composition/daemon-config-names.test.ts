import { describe, expect, test } from "bun:test";
import { absolute, load, refusalOf } from "./_daemon-config-rig.ts";
import { NAMED_SETTINGS } from "./_daemon-config-settings.ts";

interface RefusalRow {
  readonly raw: string;
  readonly message: string;
}

const OTHER_EXTENSION_REFUSALS: readonly RefusalRow[] = [
  {
    raw: "rewards",
    message:
      "TORAD_SEATD_EXTENSIONS names 'rewards', which is not an extension: this build runs none (got 'rewards')",
  },
  {
    raw: "rewards,claims",
    message:
      "TORAD_SEATD_EXTENSIONS names 'rewards', which is not an extension: this build runs none (got 'rewards,claims')",
  },
  {
    raw: ",claims",
    message:
      "TORAD_SEATD_EXTENSIONS names '', which is not an extension: this build runs none (got ',claims')",
  },
  {
    raw: "Claims",
    message:
      "TORAD_SEATD_EXTENSIONS names 'Claims', which is not an extension: this build runs none (got 'Claims')",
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

describe("configured extensions", () => {
  test("unset or blank, the daemon starts", () => {
    expect(load().rootDir).toBe(absolute("/home/tester/.local/state/seatd"));
    expect(load(["HOME", "/h"], ["SEATD_EXTENSIONS", "  "]).rootDir).toBe(absolute("/h/.local/state/seatd"));
  });

  test("naming claims stops the daemon, saying claims moved to the gym, under the name it was set by", () => {
    for (const variable of ["SEATD_EXTENSIONS", "TORAD_SEATD_EXTENSIONS"]) {
      for (const raw of ["claims", " claims ", "claims,rewards"]) {
        expect(refusalOf(["HOME", "/h"], [variable, raw])).toBe(
          `${variable} names 'claims', which seatd no longer runs: claims moved to the gym, which asks seatd whose token a claim carries through identify; unset ${variable} (got '${raw.trim()}')`,
        );
      }
    }
  });

  test("any other name stops the daemon, naming the entry, since this build runs no extension", () => {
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
  test("unset or blank, there are none", () => {
    expect(load().roles).toEqual([]);
    expect(load(["HOME", "/h"], ["TORAD_SEATD_ROLES", "  "]).roles).toEqual([]);
  });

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
  for (const row of NAMED_SETTINGS) {
    test(`${row.current} sets what ${row.former} sets, and the two disagreeing stop the daemon`, () => {
      expect(row.seen(load(["HOME", "/h"], [row.current, row.given]))).toEqual(row.expected);
      expect(row.seen(load(["HOME", "/h"], [row.former, row.given]))).toEqual(row.expected);
      expect(
        row.seen(load(["HOME", "/h"], [row.current, row.given], [row.former, ` ${row.given} `])),
      ).toEqual(row.expected);
      expect(() => load(["HOME", "/h"], [row.current, row.given], [row.former, row.other])).toThrow(
        `${row.current} and ${row.former} name one setting and hold different values: unset one, or set both alike`,
      );
    });

    const { refused } = row;
    if (refused !== undefined) {
      test(`a value ${row.current} refuses is reported under the name it was set by`, () => {
        expect(refusalOf(["HOME", "/h"], [row.current, refused]).startsWith(`${row.current} `)).toBe(true);
        expect(refusalOf(["HOME", "/h"], [row.former, refused]).startsWith(`${row.former} `)).toBe(true);
      });
    }
  }

  test("a conflict message never carries either value", () => {
    const message = refusalOf(
      ["HOME", "/h"],
      ["SEATD_SCREEN_ENGINE_LIBRARY", "/secret/one.so"],
      ["TORAD_SEATD_SCREEN_ENGINE_LIBRARY", "/secret/two.so"],
    );
    expect(message).toContain("SEATD_SCREEN_ENGINE_LIBRARY");
    expect(message).not.toContain("secret");
  });
});

describe("the default root, which the seat scopes that name no root count for", () => {
  test("is the root found when none is named, whatever root the daemon runs on", () => {
    expect(load().defaultRootDir).toBe(absolute("/home/tester/.local/state/seatd"));
    for (const variable of ["SEATD_ROOT", "TORAD_FLEET_ROOT"]) {
      expect(load(["HOME", "/h"], [variable, "/srv/other"]).defaultRootDir).toBe(
        absolute("/h/.local/state/seatd"),
      );
    }
  });

  test("follows an absolute XDG_STATE_HOME, as the root found by default does", () => {
    expect(
      load(["HOME", "/h"], ["XDG_STATE_HOME", "/state"], ["SEATD_ROOT", "/srv/other"]).defaultRootDir,
    ).toBe(absolute("/state/seatd"));
  });
});
