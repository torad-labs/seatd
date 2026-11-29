import { describe, expect, test } from "bun:test";
import { runRows as runArgumentRows } from "./_verb-argument-rows.ts";
import { accepts, refusal, runRows, without } from "./_verb-result-rows.ts";
import { helloCapabilities } from "./capabilities.ts";
import type { JsonObject } from "./json-value.types.ts";
import { SEAT_GROUPS_CAPABILITY } from "./seat-placement.ts";
import {
  GROUP_SET_VERB,
  GROUP_STATUS_VERB,
  readGroupSetResult,
  readGroupStatusResult,
} from "./verb-group.ts";
import { VERB_CAPABILITIES, VERB_TABLE } from "./verbs.ts";
import { parseDeclare, parseStart } from "./verbs-lifecycle.ts";
import { parseSpawn } from "./verbs-spawn-labels.ts";

/*
 * Seat groups on the wire (28-seat-groups.md): `spawn`, `declare` and `start` name a group, a spawn may carry its
 * seat's own caps, `groupSet` sets a group's caps and `groupStatus` reads its use. Whether a group's name or a cap is
 * one the daemon accepts is the daemon's to judge; the wire only holds each field to its type.
 */

const NO_CAPS = {
  memoryHigh: null,
  memoryMax: null,
  cpuQuota: null,
  tasksMax: null,
  cpuWeight: null,
  ioWeight: null,
};
const CAPS: JsonObject = { ...NO_CAPS, memoryHigh: 8_589_934_592, cpuQuota: 400, cpuWeight: 50 };
const STATUS: JsonObject = {
  group: "space",
  slice: "app-seatd-space.slice",
  isActive: true,
  memoryBytes: 1024,
  cpuUsec: 30,
  cpuUserUsec: 20,
  cpuSystemUsec: 10,
  tasks: 2,
  caps: CAPS,
  seats: [
    { seat: "files", group: "space-programs", scope: "seatd-spawn-files-0a1b2c3d.scope" },
    { group: "space-sessions", scope: "seatd-spawn-other-4e5f6a7b.scope" },
  ],
};

describe("a launch's group and caps", () => {
  test("spawn carries a group and its seat's caps as sent", () => {
    const parsed = parseSpawn({
      seat: "files",
      provider: "/usr/bin/bun",
      group: "space-programs",
      limits: { memoryMax: "512M", cpuWeight: 20 },
    });
    expect(parsed).toMatchObject({
      ok: true,
      value: { group: "space-programs", limits: { memoryMax: "512M", cpuWeight: 20 } },
    });
  });

  test("a spawn that names no group and no caps carries neither", () => {
    const parsed = parseSpawn({ seat: "files", provider: "/usr/bin/bun" });
    expect(parsed.ok && "group" in parsed.value).toBe(false);
    expect(parsed.ok && "limits" in parsed.value).toBe(false);
  });

  test("a group that is not a string, or caps that are not an object, are refused", () => {
    expect<unknown>(parseSpawn({ seat: "s", provider: "p", group: 7 })).toEqual(
      refusal("group must be a string"),
    );
    expect<unknown>(parseSpawn({ seat: "s", provider: "p", limits: "512M" })).toEqual(
      refusal("limits must be an object"),
    );
    expect<unknown>(parseDeclare({ seat: "s", provider: "p", workDir: "/w", group: ["a"] })).toEqual(
      refusal("group must be a string"),
    );
    expect<unknown>(parseStart({ seat: "s", group: false })).toEqual(refusal("group must be a string"));
  });

  test("declare and start carry a group, and one left out keeps what is stored", () => {
    expect<unknown>(
      parseDeclare({ seat: "s", provider: "p", workDir: "/w", group: "space-sessions" }),
    ).toMatchObject({
      ok: true,
      value: { group: "space-sessions" },
    });
    expect<unknown>(parseStart({ seat: "s", group: "space-sessions" })).toMatchObject({
      ok: true,
      value: { group: "space-sessions" },
    });
    expect<unknown>(parseStart({ seat: "s" })).toMatchObject({ ok: true, value: { group: undefined } });
  });
});

describe("groupSet's and groupStatus's arguments", () => {
  runArgumentRows(GROUP_SET_VERB.parseArguments, [
    {
      name: "a group and its caps",
      args: { group: "space", caps: { memoryHigh: "8G", cpuQuota: "none" } },
      expected: accepts({ group: "space", caps: { memoryHigh: "8G", cpuQuota: "none" } }),
    },
    { name: "no group", args: { caps: {} }, expected: refusal("missing group") },
    { name: "no caps", args: { group: "space" }, expected: refusal("caps must be an object") },
    {
      name: "caps that are not an object",
      args: { group: "space", caps: [] },
      expected: refusal("caps must be an object"),
    },
  ]);
  runArgumentRows(GROUP_STATUS_VERB.parseArguments, [
    { name: "a group", args: { group: "space" }, expected: accepts({ group: "space" }) },
    { name: "no group", args: {}, expected: refusal("missing group") },
  ]);
});

describe("groupSet's reply", () => {
  runRows(readGroupSetResult, [
    {
      name: "the group, its slice and its caps as now set",
      result: { group: "space", slice: "app-seatd-space.slice", caps: CAPS },
      expected: accepts({ group: "space", slice: "app-seatd-space.slice", caps: CAPS }),
    },
    {
      name: "a field this build does not know is left out",
      result: { group: "space", slice: "app-seatd-space.slice", caps: { ...CAPS, swapMax: 1 }, later: true },
      expected: accepts({ group: "space", slice: "app-seatd-space.slice", caps: CAPS }),
    },
    {
      name: "a reply with no caps",
      result: { group: "space", slice: "app-seatd-space.slice" },
      expected: refusal("reply has no caps"),
    },
    {
      name: "a cap that is neither a number nor null",
      result: { group: "space", slice: "app-seatd-space.slice", caps: { ...CAPS, tasksMax: "4096" } },
      expected: refusal("reply has no tasksMax"),
    },
  ]);
});

describe("groupStatus's reply", () => {
  runRows(readGroupStatusResult, [
    { name: "a group's use, caps and seats", result: STATUS, expected: accepts(STATUS) },
    {
      name: "a field this build does not know is left out",
      result: { ...STATUS, memoryPeakBytes: 4096 },
      expected: accepts(STATUS),
    },
    {
      name: "a reply with no memory",
      result: without(STATUS, "memoryBytes"),
      expected: refusal("reply has no memoryBytes"),
    },
    {
      name: "a seat with no scope",
      result: { ...STATUS, seats: [{ seat: "files", group: "space" }] },
      expected: refusal("reply has no scope"),
    },
  ]);
});

describe("seat-groups", () => {
  test("both verbs are reserved to the host and the roles, and offered behind seat-groups", () => {
    for (const verb of [VERB_TABLE.groupSet, VERB_TABLE.groupStatus]) {
      expect(verb.verbClass).toBe("reserved");
      expect(verb.capability).toBe(SEAT_GROUPS_CAPABILITY);
    }
  });

  test("seat-groups takes the next place in the hello, after spawn-detached", () => {
    expect(GROUP_SET_VERB.addedCapabilities).toEqual([
      { capability: SEAT_GROUPS_CAPABILITY, place: 28, optIn: undefined },
    ]);
    const hello = helloCapabilities(VERB_CAPABILITIES);
    expect(hello.indexOf(SEAT_GROUPS_CAPABILITY)).toBe(hello.indexOf("spawn-detached") + 1);
  });
});
