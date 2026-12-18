import { describe, expect, test } from "bun:test";
import { type Draws, drawsFrom } from "./_generated-inputs.ts";
import {
  CAP_NAMES,
  type CapCeiling,
  type CapCeilings,
  type CapName,
  capAboveCeiling,
  DEFAULT_WEIGHT,
  formatCapAmount,
  MAX_WEIGHT,
  parseCaps,
  parseSeatLimits,
} from "./seat-caps.ts";

/*
 * A cap a caller asks of a seat or a group: memory in bytes, written as a size with a base-1024 suffix; CPU quota in percent
 * of one CPU; a task count; and a weight from 1 to 10000. Whatever is accepted must be the amount it spells, and a
 * cap is refused against the daemon's ceiling exactly when it is above it.
 */

const RUNS = 1000;
const KIBI = 1024;
const MEBI: number = KIBI * KIBI;
const GIBI: number = MEBI * KIBI;
const TEBI: number = GIBI * KIBI;
const FRACTIONAL_BYTES = 1.5;
const SUFFIXES: readonly (readonly [suffix: string, factor: number])[] = [
  ["", 1],
  ["K", KIBI],
  ["M", MEBI],
  ["G", GIBI],
  ["T", TEBI],
];
const MAX_UNITS = 1_048_576;
const MAX_PERCENT = 100_000;
const MAX_TASKS = 1_000_000;
const SIZES_SEED = 3;
const ROUND_TRIP_SEED = 4;
const CEILINGS_SEED = 5;
const SEAT_MEMORY_MEBIBYTES = 512;
const SEAT_QUOTA_PERCENT = 150;
const SEAT_CPU_WEIGHT = 20;
const ASKED_GIBIBYTES = 32;
const CEILING_GIBIBYTES = 16;
const STRICT = { subject: "caps", isNoneAllowed: false } as const;
const LENIENT = { subject: "caps", isNoneAllowed: true } as const;
const LIMITS: readonly CapName[] = ["memoryHigh", "memoryMax", "cpuQuota", "tasksMax"];
const WEIGHTS: readonly CapName[] = ["cpuWeight", "ioWeight"];

/** Values that are no amount of their cap, each refused naming it. */
const NOT_AMOUNTS: readonly (readonly [CapName, unknown])[] = [
  ["memoryHigh", "0"],
  ["memoryHigh", "lots"],
  ["memoryHigh", "50%"],
  ["memoryMax", "1.5G"],
  ["memoryMax", "1g"],
  ["memoryMax", "1P"],
  ["memoryMax", -1],
  ["memoryMax", FRACTIONAL_BYTES],
  ["memoryMax", Number.MAX_SAFE_INTEGER + 1],
  ["cpuQuota", "4"],
  ["cpuQuota", "0%"],
  ["cpuQuota", "12.5%"],
  ["cpuQuota", `${MAX_PERCENT + 1}%`],
  ["tasksMax", "-1"],
  ["tasksMax", 0],
  ["tasksMax", "infinity"],
  ["cpuWeight", 0],
  ["cpuWeight", MAX_WEIGHT + 1],
  ["ioWeight", "10001"],
  ["ioWeight", true],
  ["ioWeight", null],
];

/** The most units of a suffix a size may hold and still be a whole number of bytes a double counts exactly. */
function unitsBelowSafe(factor: number): number {
  return Math.min(MAX_UNITS, Math.floor(Number.MAX_SAFE_INTEGER / factor));
}

/** A valid amount for the cap, in its own unit. */
function amountFor(draws: Draws, name: CapName): number {
  switch (name) {
    case "memoryHigh":
    case "memoryMax": {
      const [, factor] = draws.pick(SUFFIXES);
      return draws.between(1, unitsBelowSafe(factor)) * factor;
    }
    case "cpuQuota":
      return draws.between(1, MAX_PERCENT);
    case "tasksMax":
      return draws.between(1, MAX_TASKS);
    default:
      return draws.between(1, MAX_WEIGHT);
  }
}

/** Every cap unbounded but `name`, whose ceiling is `amount`. */
function ceilingsWith(name: CapName, amount: number | undefined): CapCeilings {
  const ceilingOf = (cap: CapName): CapCeiling => {
    if (cap === name) {
      return { amount, setting: `SETTING_${cap}` };
    }
    return { amount: undefined, setting: `SETTING_${cap}` };
  };
  return {
    memoryHigh: ceilingOf("memoryHigh"),
    memoryMax: ceilingOf("memoryMax"),
    cpuQuota: ceilingOf("cpuQuota"),
    tasksMax: ceilingOf("tasksMax"),
    cpuWeight: ceilingOf("cpuWeight"),
    ioWeight: ceilingOf("ioWeight"),
  };
}

describe("cap amounts", () => {
  test("a size with a K, M, G or T suffix is that many kibibytes, mebibytes, gibibytes or tebibytes", () => {
    const draws = drawsFrom(SIZES_SEED);
    for (let run = 0; run < RUNS; run += 1) {
      const [suffix, factor] = draws.pick(SUFFIXES);
      const units = draws.between(1, unitsBelowSafe(factor));
      for (const name of ["memoryHigh", "memoryMax"] as const) {
        expect(parseCaps({ [name]: `${units}${suffix}` }, STRICT)).toEqual({
          ok: true,
          value: { [name]: units * factor },
        });
        expect(parseCaps({ [name]: units * factor }, STRICT)).toEqual({
          ok: true,
          value: { [name]: units * factor },
        });
      }
    }
  });

  test("every cap's amount, written as the refusal writes it, reads back as the same amount", () => {
    const draws = drawsFrom(ROUND_TRIP_SEED);
    for (let run = 0; run < RUNS; run += 1) {
      for (const name of CAP_NAMES) {
        const amount = amountFor(draws, name);
        expect(parseCaps({ [name]: formatCapAmount(name, amount) }, STRICT)).toEqual({
          ok: true,
          value: { [name]: amount },
        });
      }
    }
  });

  test("none removes a cap where it is allowed and is refused where it is not", () => {
    for (const name of CAP_NAMES) {
      expect(parseCaps({ [name]: "none" }, LENIENT)).toEqual({ ok: true, value: { [name]: "none" } });
      expect(parseCaps({ [name]: "none" }, STRICT)).toMatchObject({ ok: false });
    }
  });
});

describe("refused amounts", () => {
  test("a seat's limits are the amounts asked, and none is refused since a seat's scope always has its caps", () => {
    const asked = {
      memoryMax: `${SEAT_MEMORY_MEBIBYTES}M`,
      cpuQuota: `${SEAT_QUOTA_PERCENT}%`,
      cpuWeight: SEAT_CPU_WEIGHT,
    };
    expect(parseSeatLimits(asked, "limits")).toEqual({
      ok: true,
      value: {
        memoryMax: SEAT_MEMORY_MEBIBYTES * MEBI,
        cpuQuota: SEAT_QUOTA_PERCENT,
        cpuWeight: SEAT_CPU_WEIGHT,
      },
    });
    expect(parseSeatLimits({ memoryMax: "none" }, "limits")).toEqual({
      ok: false,
      error: expect.stringContaining("limits.memoryMax"),
    });
  });

  test("an amount that is not one is refused, naming the cap", () => {
    for (const [name, value] of NOT_AMOUNTS) {
      expect(parseCaps({ [name]: value }, LENIENT)).toEqual({
        ok: false,
        error: expect.stringContaining(`caps.${name}`),
      });
    }
    expect(parseCaps({ memory: "1G" }, LENIENT).ok).toBe(false);
    expect(parseCaps("1G", LENIENT).ok).toBe(false);
    expect(parseCaps([], LENIENT).ok).toBe(false);
  });
});

describe("the refusal of an amount", () => {
  test("says how that cap is written, in the spelling of its own unit", () => {
    const spellings: readonly (readonly [CapName, string, string])[] = [
      ["memoryMax", "lots", "a size such as 512M or 8G, or bytes"],
      ["memoryHigh", "lots", "a size such as 512M or 8G, or bytes"],
      ["cpuQuota", "lots", "a whole percent of one CPU such as 400%, from 1% to 100000%"],
      ["tasksMax", "lots", "a whole number of tasks, at least 1"],
      ["cpuWeight", "lots", "a whole weight from 1 to 10000"],
      ["ioWeight", "lots", "a whole weight from 1 to 10000"],
    ];
    for (const [name, value, spelling] of spellings) {
      expect(parseCaps({ [name]: value }, STRICT)).toEqual({
        ok: false,
        error: `caps.${name} must be ${spelling} (got "${value}")`,
      });
    }
  });
});

describe("cap ceilings", () => {
  test("a cap is refused exactly when its amount is above the daemon's ceiling for it", () => {
    const draws = drawsFrom(CEILINGS_SEED);
    for (let run = 0; run < RUNS; run += 1) {
      for (const name of CAP_NAMES) {
        const asked = amountFor(draws, name);
        const ceiling = amountFor(draws, name);
        const reason = capAboveCeiling({ [name]: asked }, ceilingsWith(name, ceiling));
        expect(reason === undefined).toBe(asked <= ceiling);
        expect(capAboveCeiling({ [name]: asked }, ceilingsWith(name, undefined))).toBeUndefined();
      }
    }
  });

  test("the refusal names the cap, what was asked, the ceiling and the setting that sets it", () => {
    const reason = capAboveCeiling(
      { memoryHigh: ASKED_GIBIBYTES * GIBI },
      ceilingsWith("memoryHigh", CEILING_GIBIBYTES * GIBI),
    );
    expect(reason).toBe("memoryHigh 32G is above this daemon's ceiling of 16G (SETTING_memoryHigh)");
  });

  test("none is above any limit's ceiling, and amounts to the default weight for a weight", () => {
    for (const name of LIMITS) {
      expect(capAboveCeiling({ [name]: "none" }, ceilingsWith(name, MAX_WEIGHT))).toContain(name);
      expect(capAboveCeiling({ [name]: "none" }, ceilingsWith(name, undefined))).toBeUndefined();
    }
    for (const name of WEIGHTS) {
      expect(capAboveCeiling({ [name]: "none" }, ceilingsWith(name, DEFAULT_WEIGHT))).toBeUndefined();
      expect(capAboveCeiling({ [name]: "none" }, ceilingsWith(name, DEFAULT_WEIGHT - 1))).toContain(name);
    }
  });
});
