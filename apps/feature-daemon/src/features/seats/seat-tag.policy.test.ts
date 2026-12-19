import { describe, expect, test } from "bun:test";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { parseWorkLabel, type WorkLabel } from "#kernel/work-label.ts";
import type { HeldTag } from "./seat.types.ts";
import type { SeatLaunch } from "./seat-launch-tag.policy.ts";
import { readSeatTag, type SeatTag, writeSeatTag } from "./seat-tag.policy.ts";

/*
 * A seat's tag carries the seat to the next daemon (20-terminal-holder.md section 6.2), read under doc
 * 19's compatibility rule: unknown fields are ignored, and a tag this release cannot read is refused
 * with its reason, never guessed at.
 */

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

function workNamed(raw: string): WorkLabel {
  const work = parseWorkLabel(raw);
  if (!work.ok) {
    throw new Error(`bad work label in test: ${raw}`);
  }
  return work.value;
}

function groupNamed(raw: string): SeatGroup {
  const parsed = parseSeatGroup(raw);
  if (!parsed.ok) {
    throw new Error(`bad group name in test: ${raw}`);
  }
  return parsed.value;
}

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path ${raw} is not absolute`);
  }
  return parsed.value;
}

const TAG: SeatTag = {
  seat: seatNamed("eli-7"),
  token: "seat-token",
  isShell: false,
  executable: absolute("/usr/bin/claude"),
  args: ["--resume", "abc"],
  cwd: absolute("/srv/work"),
};

function isFields(tag: HeldTag): tag is { readonly [field: string]: HeldTag } {
  return typeof tag === "object" && tag !== null && !Array.isArray(tag);
}

function written(): { readonly [field: string]: HeldTag } {
  const tag = writeSeatTag(TAG);
  if (!isFields(tag)) {
    throw new Error("a seat's tag is written as an object");
  }
  return tag;
}

describe("a seat's tag", () => {
  test("an automatic recovery attempt survives a holder handover as optional metadata", () => {
    const tag = { ...TAG, recoveryAttempt: "automatic-attempt-7" };
    expect(readSeatTag(writeSeatTag(tag))).toEqual({ ok: true, value: tag });
  });

  test("launch environment survives a holder handover without changing old tags", () => {
    const tag = {
      ...TAG,
      env: Object.fromEntries([
        ["CLAUDE_CONFIG_DIR", "/home/test/.claude-claudex"],
        ["CODEX_HOME", "/home/test/.codex-special"],
      ]),
    };
    expect(readSeatTag(writeSeatTag(tag))).toEqual({ ok: true, value: tag });
  });

  test("reads back as the seat it was written for", () => {
    expect(readSeatTag(writeSeatTag(TAG))).toEqual({ ok: true, value: TAG });
  });

  test("a field this release does not know is ignored", () => {
    expect(readSeatTag({ ...written(), addedLater: { nested: [1, 2] } })).toEqual({ ok: true, value: TAG });
  });

  test("a tag a newer release wrote is refused with its version", () => {
    expect(readSeatTag({ ...written(), version: 2 })).toEqual({
      ok: false,
      error: "the tag is version 2, and this release reads version 1",
    });
  });

  test("a tag that is not a seat's, or not an object, is refused", () => {
    expect(readSeatTag({ ...written(), kind: "other" })).toEqual({
      ok: false,
      error: "the tag is not a seat's",
    });
    expect(readSeatTag(["seat"])).toEqual({ ok: false, error: "the tag is not an object" });
    expect(readSeatTag(null)).toEqual({ ok: false, error: "the tag is not an object" });
  });

  test("a malformed field is refused by name", () => {
    expect(readSeatTag({ ...written(), seat: "bad:name" })).toEqual({
      ok: false,
      error: "the tag is malformed: its seat is not a seat name",
    });
    expect(readSeatTag({ ...written(), cwd: "relative" })).toEqual({
      ok: false,
      error: "the tag is malformed: its cwd is not an absolute path",
    });
    expect(readSeatTag({ ...written(), args: ["ok", true] })).toEqual({
      ok: false,
      error: "the tag is malformed: its args are not all strings",
    });
    expect(readSeatTag({ ...written(), isShell: "no" })).toEqual({
      ok: false,
      error: "the tag is malformed: its isShell is not a boolean",
    });
  });
});

/** Every optional part of a launch, each either sent or left out. */
/** A launch field that is a number where its reader takes only text. */
const NOT_A_STRING = 7;

const LAUNCH_OPTIONS: readonly (readonly [string, Readonly<Record<string, unknown>>])[] = [
  ["workDir", { workDir: absolute("/srv/work") }],
  ["model", { model: "opus" }],
  ["unsetEnv", { unsetEnv: ["CLAUDE_CONFIG_DIR"] }],
  ["remainOnExit", { shouldRemainOnExit: true }],
  ["outputLog", { outputLog: absolute("/tmp/reader.log") }],
  ["outputLogMaxBytes", { outputLog: absolute("/tmp/reader.log"), outputLogMaxBytes: 0 }],
  ["size", { size: { cols: 200, rows: 50 } }],
  ["kept off", { shouldRemainOnExit: false }],
  ["group", { group: groupNamed("space-programs") }],
  ["limits", { limits: { memoryMax: 536_870_912, cpuQuota: 150, tasksMax: 256, cpuWeight: 20 } }],
  ["work", { work: workNamed("feature/staged-checks") }],
  ["session", { session: "5d0c7a52-builder-a-session" }],
];

const BASE_LAUNCH: SeatLaunch = {
  requester: { kind: "host" },
  provider: "claude",
  extraArgs: ["--print", "question"],
  env: Object.fromEntries([["PATH", "/usr/bin"]]),
  workDir: undefined,
  model: undefined,
};

function launchWith(mask: number): SeatLaunch {
  let launch: SeatLaunch = BASE_LAUNCH;
  LAUNCH_OPTIONS.forEach(([, fields], index) => {
    if (Math.floor(mask / 2 ** index) % 2 === 1) {
      launch = { ...launch, ...fields };
    }
  });
  return launch;
}

/** What a read gives back for a launch: every field it can carry, absent ones as undefined. */
function readBack(launch: SeatLaunch): SeatLaunch {
  return {
    unsetEnv: undefined,
    shouldRemainOnExit: undefined,
    outputLog: undefined,
    outputLogMaxBytes: undefined,
    size: undefined,
    group: undefined,
    limits: undefined,
    work: undefined,
    session: undefined,
    ...launch,
  };
}

describe("a seat's launch in its tag", () => {
  test("every combination of launch options reads back as the launch that was written", () => {
    for (let mask = 0; mask < 2 ** LAUNCH_OPTIONS.length; mask += 1) {
      const launch = launchWith(mask);
      expect(readSeatTag(writeSeatTag({ ...TAG, launch }))).toEqual({
        ok: true,
        value: { ...TAG, launch: readBack(launch) },
      });
    }
  });

  test("a tag with no launch, as an earlier release wrote it, still reads", () => {
    expect(readSeatTag(written())).toEqual({ ok: true, value: TAG });
  });

  test("a malformed launch field refuses the tag with its reason instead of guessing", () => {
    const launch = writeSeatTag({ ...TAG, launch: launchWith(2 ** LAUNCH_OPTIONS.length - 1) });
    if (!isFields(launch)) {
      throw new Error("a tag is written as an object");
    }
    const fields = launch.launch;
    if (fields === undefined || !isFields(fields)) {
      throw new Error("a launch is written as an object");
    }
    for (const [name, bad] of [
      ["requester", "nobody at all"],
      ["provider", true],
      ["extraArgs", "--print"],
      ["env", Object.fromEntries([["PATH", 1]])],
      ["workDir", "relative"],
      ["unsetEnv", [1]],
      ["remainOnExit", "yes"],
      ["session", true],
      ["outputLogMaxBytes", -1],
      ["cols", 1],
      ["group", "Space"],
      ["group", ["space"]],
      ["limits", { memoryMax: "lots" }],
      ["limits", { memoryMax: "none" }],
      ["limits", "512M"],
      ["work", "Feature/x"],
      ["work", NOT_A_STRING],
      ["kind", "daemon"],
      ["ephemeral", "yes"],
      ["tags", { bad: "" }],
    ] as const) {
      const read = readSeatTag({ ...launch, launch: { ...fields, [name]: bad } });
      expect(read.ok).toBe(false);
    }
  });
});

describe("a seat's classification in its launch tag", () => {
  test("round-trips kind, ephemeral, and tags in the launch tag, including __proto__", () => {
    const tags = Object.fromEntries([
      ["run", "nightly-9"],
      ["__proto__", "safe"],
    ]);
    const classified: SeatLaunch = { ...BASE_LAUNCH, kind: "worker", isEphemeral: true, tags };
    const read = readSeatTag(writeSeatTag({ ...TAG, launch: classified }));
    expect(read.ok).toBe(true);
    if (!read.ok || read.value.launch === undefined) {
      throw new Error("expected classified launch");
    }
    expect(read.value.launch.kind).toBe("worker");
    expect(read.value.launch.isEphemeral).toBe(true);
    expect(Object.entries(read.value.launch.tags ?? {})).toEqual(Object.entries(tags));
    expect(Object.getPrototypeOf(read.value.launch.tags)).toBe(Object.prototype);
  });
});
