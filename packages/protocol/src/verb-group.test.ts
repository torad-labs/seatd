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

  test("a group that is not a string, or caps that are not an object, are refused", () => {
    const badGroup = { seat: "s", provider: "p", workDir: "/w", group: 7 };
    const invalid = refusal("group must be a string");
    expect<unknown>(parseDeclare(badGroup)).toEqual(invalid);
    expect<unknown>(parseStart(badGroup)).toEqual(invalid);
    expect<unknown>(parseSpawn(badGroup)).toEqual(invalid);
    expect<unknown>(parseSpawn({ seat: "s", provider: "p", limits: "512M" })).toEqual(
      refusal("limits must be an object"),
    );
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

test("neither a read nor a change may default a missing group", () => {
  expect<unknown>(GROUP_SET_VERB.parseArguments({ caps: {} })).toEqual(refusal("missing group"));
  expect<unknown>(GROUP_STATUS_VERB.parseArguments({})).toEqual(refusal("missing group"));
  expect<unknown>(GROUP_STATUS_VERB.parseArguments({ group: "space", caps: {} })).toEqual(
    accepts({ group: "space" }),
  );
});

test("groupSet requires a caps object and carries the raw units to the daemon", () => {
  const group = "space";
  const caps = { memoryHigh: "8G", cpuQuota: "none" };
  expect<unknown>(GROUP_SET_VERB.parseArguments({ group, caps })).toEqual(accepts({ group, caps }));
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
