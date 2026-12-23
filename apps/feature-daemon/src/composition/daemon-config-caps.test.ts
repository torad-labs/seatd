import { describe, expect, test } from "bun:test";
import { absolute, DEFAULT_SEATS, HOST_MEMORY_BYTES, load, refusalOf } from "./_daemon-config-rig.ts";

/*
 * The most a caller may ask of a seat's caps and of a group's (28-seat-groups.md). A seat's ceilings are the caps
 * every seat already runs under, so a spawn can ask less than the operator set and never more. A group's are their
 * own settings, unbounded for a limit and systemd's default for a weight until the operator raises them. Each names
 * the variable that sets it, so a refusal tells the caller what to change.
 */

/** 4G, 6G and 16G, as the settings below write them. */
const FOUR_GIBIBYTES = 4_294_967_296;
const SIX_GIBIBYTES = 6_442_450_944;
const SIXTEEN_GIBIBYTES = 17_179_869_184;
/** A quarter of the host's 64G, for a ceiling written as 25%. */
const QUARTER_OF_HOST = 17_179_869_184;

describe("default seat and group caps", () => {
  test("defaults bound each seat by its scope limits but leave groups unbounded except for weights", () => {
    const config = load();
    const { seatLimits } = config;
    expect(seatLimits.maxSeats).toBe(DEFAULT_SEATS);
    expect(seatLimits.scopeLimits).toMatchObject({
      memoryHigh: "4G",
      memoryMax: "6G",
      memorySwapMax: "1G",
    });
    expect(seatLimits.scopeLimits.cpuWeight).toBeUndefined();
    expect(seatLimits.scopeStops).toEqual({ attemptLimit: 5, retryDelayMs: 2000 });
    expect(seatLimits.defaultWorkDir).toBe(absolute("/work"));
    expect(seatLimits.capCeilings).toEqual({
      memoryHigh: { amount: FOUR_GIBIBYTES, setting: "SEATD_SEAT_MEMORY_HIGH" },
      memoryMax: { amount: SIX_GIBIBYTES, setting: "SEATD_SEAT_MEMORY_MAX" },
      cpuQuota: { amount: 800, setting: "SEATD_SEAT_CPU_QUOTA" },
      tasksMax: { amount: 4096, setting: "SEATD_SEAT_TASKS_MAX" },
      cpuWeight: { amount: 100, setting: "SEATD_SEAT_CPU_WEIGHT" },
      ioWeight: { amount: 100, setting: "SEATD_SEAT_IO_WEIGHT" },
    });
    expect(config.groupCapCeilings).toEqual({
      memoryHigh: { amount: undefined, setting: "SEATD_GROUP_MEMORY_HIGH_CEILING" },
      memoryMax: { amount: undefined, setting: "SEATD_GROUP_MEMORY_MAX_CEILING" },
      cpuQuota: { amount: undefined, setting: "SEATD_GROUP_CPU_QUOTA_CEILING" },
      tasksMax: { amount: undefined, setting: "SEATD_GROUP_TASKS_MAX_CEILING" },
      cpuWeight: { amount: 100, setting: "SEATD_GROUP_CPU_WEIGHT_CEILING" },
      ioWeight: { amount: 100, setting: "SEATD_GROUP_IO_WEIGHT_CEILING" },
    });
  });
});

describe("configured seat and group caps", () => {
  test("scope weights and seat ceilings follow seat settings independently of group ceilings", () => {
    const config = load(
      ["HOME", "/h"],
      ["TORAD_SEAT_MEMORY_HIGH", "50%"],
      ["SEATD_SEAT_MEMORY_MAX", "infinity"],
      ["SEATD_SEAT_CPU_QUOTA", "250%"],
      ["SEATD_SEAT_TASKS_MAX", "512"],
      ["SEATD_SEAT_CPU_WEIGHT", "300"],
      ["SEATD_SEAT_IO_WEIGHT", "50"],
      ["SEATD_GROUP_MEMORY_HIGH_CEILING", "16G"],
      ["SEATD_GROUP_MEMORY_MAX_CEILING", "25%"],
      ["SEATD_GROUP_CPU_QUOTA_CEILING", "1600%"],
      ["SEATD_GROUP_TASKS_MAX_CEILING", "20000"],
      ["SEATD_GROUP_CPU_WEIGHT_CEILING", "1000"],
      ["SEATD_GROUP_IO_WEIGHT_CEILING", "500"],
    );
    expect(config.seatLimits.scopeLimits).toMatchObject({ cpuWeight: 300, ioWeight: 50 });
    expect(config.seatLimits.capCeilings).toMatchObject({
      memoryHigh: { amount: HOST_MEMORY_BYTES / 2, setting: "TORAD_SEAT_MEMORY_HIGH" },
      memoryMax: { amount: undefined },
      cpuQuota: { amount: 250 },
      tasksMax: { amount: 512 },
      cpuWeight: { amount: 300 },
      ioWeight: { amount: 50 },
    });
    expect(config.groupCapCeilings).toMatchObject({
      memoryHigh: { amount: SIXTEEN_GIBIBYTES },
      memoryMax: { amount: QUARTER_OF_HOST },
      cpuQuota: { amount: 1600 },
      tasksMax: { amount: 20_000 },
      cpuWeight: { amount: 1000 },
      ioWeight: { amount: 500 },
    });
  });

  test("invalid seat weights and quotas stop the daemon, naming the variable", () => {
    expect(refusalOf(["HOME", "/h"], ["SEATD_SEAT_CPU_WEIGHT", "0"])).toContain("SEATD_SEAT_CPU_WEIGHT");
    expect(refusalOf(["HOME", "/h"], ["SEATD_SEAT_IO_WEIGHT", "10001"])).toContain("SEATD_SEAT_IO_WEIGHT");
    expect(refusalOf(["HOME", "/h"], ["SEATD_SEAT_CPU_QUOTA", "eight"])).toContain("SEATD_SEAT_CPU_QUOTA");
  });

  test("invalid group ceilings stop the daemon, naming the variable", () => {
    expect(refusalOf(["HOME", "/h"], ["SEATD_GROUP_MEMORY_HIGH_CEILING", "lots"])).toContain(
      "SEATD_GROUP_MEMORY_HIGH_CEILING",
    );
    expect(refusalOf(["HOME", "/h"], ["SEATD_GROUP_TASKS_MAX_CEILING", "-1"])).toContain(
      "SEATD_GROUP_TASKS_MAX_CEILING",
    );
  });
});
