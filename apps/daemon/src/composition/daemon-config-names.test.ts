import { expect, test } from "bun:test";
import { type EnvEntry, load, refusalOf } from "./_daemon-config-rig.ts";
import { NAMED_SETTINGS } from "./_daemon-config-settings.ts";

interface RefusalRow {
  readonly raw: string;
  readonly message: string;
}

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

const home: EnvEntry = ["HOME", "/h"];

/** What stops the daemon when a setting's two names disagree: it names both, and neither value. */
function conflictOf(current: string, former: string): string {
  return `${current} and ${former} name one setting and hold different values: unset one, or set both alike`;
}

test("roles are an ordered list of unique, valid names, empty by default", () => {
  expect(load().roles).toEqual([]);
  expect(load(home, ["TORAD_SEATD_ROLES", "  "]).roles).toEqual([]);
  const config = load(home, ["TORAD_SEATD_ROLES", "orchestrator, gym,eval-2"]);
  expect<readonly string[]>(config.roles).toEqual(["orchestrator", "gym", "eval-2"]);
  for (const row of ROLE_REFUSALS) {
    expect(refusalOf(home, ["TORAD_SEATD_ROLES", row.raw]), row.raw).toBe(row.message);
  }
});

test("a setting reads and refuses alike under both its names, alone or among all the others, and a conflict names neither value", () => {
  const current = NAMED_SETTINGS.map((row): EnvEntry => [row.current, row.given]);
  const former = NAMED_SETTINGS.map((row): EnvEntry => [row.former, ` ${row.given} `]);
  const expected = Object.fromEntries(NAMED_SETTINGS.map((row) => [row.current, row.expected]));
  for (const [names, entries] of [
    ["current", current],
    ["former", former],
    ["both", [...current, ...former]],
  ] as const) {
    const loaded = load(home, ...entries);
    const seen = Object.fromEntries(NAMED_SETTINGS.map((row) => [row.current, row.seen(loaded)]));
    expect(seen, names).toEqual(expected);
  }

  for (const [index, row] of NAMED_SETTINGS.entries()) {
    const given: EnvEntry = [row.current, row.given];
    const other: EnvEntry = [row.former, row.other];
    for (const entries of [
      [given],
      [[row.former, row.given]],
      [given, [row.former, ` ${row.given} `]],
    ] as const) {
      expect(row.seen(load(home, ...entries)), JSON.stringify(entries)).toEqual(row.expected);
    }
    const conflict = conflictOf(row.current, row.former);
    expect(refusalOf(home, given, other), row.current).toBe(conflict);
    expect(refusalOf(home, ...current, ...former.with(index, other)), row.current).toBe(conflict);
  }

  const invalid = NAMED_SETTINGS.filter((row) => row.refused !== undefined);
  expect(invalid.length).toBeGreaterThan(0);
  for (const row of invalid) {
    const refusal = refusalOf(home, [row.current, row.refused]);
    expect(refusal, row.current).toStartWith(`${row.current} `);
    expect(refusalOf(home, [row.former, row.refused]), row.former).toBe(
      refusal.replace(row.current, row.former),
    );
  }
});
