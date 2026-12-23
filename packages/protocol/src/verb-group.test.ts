import { describe, expect, test } from "bun:test";
import { accepts, refusal, without } from "./_verb-result-rows.ts";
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

test("every launch accepts the same group and rejects non-strings rather than dropping them", () => {
  const launch = { seat: "files", provider: "/usr/bin/bun", workDir: "/w" };
  const group = "space-programs";
  for (const parse of [parseSpawn, parseDeclare, parseStart]) {
    expect(parse({ ...launch, group })).toMatchObject({ ok: true, value: { group } });
    expect<unknown>(parse({ ...launch, group: 7 })).toEqual(refusal("group must be a string"));
  }
  expect<unknown>(parseStart({ seat: "files" })).toMatchObject({ ok: true, value: { group: undefined } });
  const limits = { memoryMax: "512M", cpuWeight: 20 };
  expect(parseSpawn({ ...launch, group, limits })).toMatchObject({ ok: true, value: { group, limits } });
  expect<unknown>(parseSpawn({ ...launch, limits: "512M" })).toEqual(refusal("limits must be an object"));
});

test("a group is mandatory for both verbs but only groupSet takes caps", () => {
  const group = "space";
  const caps = { memoryHigh: "8G", cpuQuota: "none" };
  const request = { group, caps };
  expect<unknown>(GROUP_SET_VERB.parseArguments({ caps })).toEqual(refusal("missing group"));
  expect<unknown>(GROUP_STATUS_VERB.parseArguments({})).toEqual(refusal("missing group"));
  expect<unknown>(GROUP_STATUS_VERB.parseArguments(request)).toEqual(accepts({ group }));
  expect<unknown>(GROUP_SET_VERB.parseArguments(request)).toEqual(accepts(request));
  expect<unknown>(GROUP_SET_VERB.parseArguments({ group, caps: [] })).toEqual(
    refusal("caps must be an object"),
  );
});

test("a caps reply ignores future fields, not missing caps or string-valued limits", () => {
  const target = { group: "space", slice: "app-seatd-space.slice" };
  expect<unknown>(readGroupSetResult({ ...target, caps: { ...CAPS, swapMax: 1 }, later: true })).toEqual(
    accepts({ ...target, caps: CAPS }),
  );
  expect<unknown>(readGroupSetResult(target)).toEqual(refusal("reply has no caps"));
  for (const key of Object.keys(CAPS)) {
    expect<unknown>(readGroupSetResult({ ...target, caps: { ...CAPS, [key]: "4096" } }), key).toEqual(
      refusal(`reply has no ${key}`),
    );
  }
});

describe("seat-groups", () => {
  test("both verbs are offered behind seat-groups", () => {
    for (const verb of [VERB_TABLE.groupSet, VERB_TABLE.groupStatus]) {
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

test("group status ignores added counters but requires memory and every member's scope", () => {
  expect<unknown>(readGroupStatusResult({ ...STATUS, memoryPeakBytes: 4096 })).toEqual(accepts(STATUS));
  expect<unknown>(readGroupStatusResult(without(STATUS, "memoryBytes"))).toEqual(
    refusal("reply has no memoryBytes"),
  );
  expect<unknown>(readGroupStatusResult({ ...STATUS, seats: [{ seat: "files", group: "space" }] })).toEqual(
    refusal("reply has no scope"),
  );
});
