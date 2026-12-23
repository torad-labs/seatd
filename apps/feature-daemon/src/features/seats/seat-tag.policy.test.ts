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

test("version one stays readable without launch data and ignores added fields, but rejects a new version", () => {
  const legacy = {
    kind: "seat",
    version: 1,
    seat: "eli-7",
    token: "seat-token",
    isShell: false,
    executable: "/usr/bin/claude",
    args: ["--resume", "abc"],
    cwd: "/srv/work",
  };
  expect(writeSeatTag(TAG)).toEqual(legacy);
  expect(readSeatTag(legacy)).toEqual({ ok: true, value: TAG });
  const extended = { ...legacy, addedLater: { nested: [1, 2] } };
  expect(readSeatTag(extended)).toEqual({ ok: true, value: TAG });
  expect(readSeatTag({ ...extended, version: 2 })).toEqual({
    ok: false,
    error: "the tag is version 2, and this release reads version 1",
  });
});

describe("a seat's tag", () => {
  test("the launch environment and automatic recovery marker both survive a holder handover", () => {
    const tag = {
      ...TAG,
      recoveryAttempt: "automatic-attempt-7",
      env: Object.fromEntries([
        ["CLAUDE_CONFIG_DIR", "/home/test/.claude-claudex"],
        ["CODEX_HOME", "/home/test/.codex-special"],
      ]),
    };
    expect(readSeatTag(writeSeatTag(tag))).toEqual({ ok: true, value: tag });
  });

  const written = writeSeatTag(TAG);
  if (!isFields(written)) {
    throw new Error("a seat's tag is written as an object");
  }

  test("a tag that is not a seat's, or not an object, is refused", () => {
    expect(readSeatTag({ ...written, kind: "other" })).toEqual({
      ok: false,
      error: "the tag is not a seat's",
    });
    expect(readSeatTag(["seat"])).toEqual({ ok: false, error: "the tag is not an object" });
    expect(readSeatTag(null)).toEqual({ ok: false, error: "the tag is not an object" });
  });

  test("a malformed field is refused by name", () => {
    expect(readSeatTag({ ...written, seat: "bad:name" })).toEqual({
      ok: false,
      error: "the tag is malformed: its seat is not a seat name",
    });
    expect(readSeatTag({ ...written, cwd: "relative" })).toEqual({
      ok: false,
      error: "the tag is malformed: its cwd is not an absolute path",
    });
    expect(readSeatTag({ ...written, args: ["ok", true] })).toEqual({
      ok: false,
      error: "the tag is malformed: its args are not all strings",
    });
    expect(readSeatTag({ ...written, isShell: "no" })).toEqual({
      ok: false,
      error: "the tag is malformed: its isShell is not a boolean",
    });
  });
});

/** A launch field that is a number where its reader takes only text. */
const NOT_A_STRING = 7;

const FULL_LAUNCH: SeatLaunch = {
  requester: { kind: "host" },
  provider: "claude",
  extraArgs: ["--print", "question"],
  env: Object.fromEntries([["PATH", "/usr/bin"]]),
  workDir: absolute("/srv/work"),
  model: "opus",
  unsetEnv: ["CLAUDE_CONFIG_DIR"],
  shouldRemainOnExit: false,
  outputLog: absolute("/tmp/reader.log"),
  outputLogMaxBytes: 0,
  size: { cols: 200, rows: 50 },
  group: groupNamed("space-programs"),
  limits: { memoryMax: 536_870_912, cpuQuota: 150, tasksMax: 256, cpuWeight: 20 },
  work: workNamed("feature/staged-checks"),
  session: "5d0c7a52-builder-a-session",
};

describe("a seat's launch in its tag", () => {
  test("a handover preserves launch options, including explicit false and a zero log budget", () => {
    const tag = { ...TAG, launch: FULL_LAUNCH };
    expect(readSeatTag(writeSeatTag(tag))).toEqual({ ok: true, value: tag });
    // Each optional field must also survive independently of its neighbors.
    const required = new Set(["requester", "provider", "extraArgs", "env"]);
    for (const field of Object.keys(FULL_LAUNCH).filter((name) => !required.has(name))) {
      const sparse = { ...FULL_LAUNCH, [field]: undefined };
      if (field === "outputLog") {
        sparse.outputLogMaxBytes = undefined;
      }
      const without = { ...TAG, launch: sparse };
      expect(readSeatTag(writeSeatTag(without))).toEqual({ ok: true, value: without });
    }
  });

  test("a minimal launch can request that a terminal stay open without setting a log or size", () => {
    const launch: SeatLaunch = {
      requester: { kind: "seat", seat: seatNamed("parent") },
      provider: "sh",
      extraArgs: [],
      env: {},
      workDir: undefined,
      model: undefined,
      shouldRemainOnExit: true,
    };
    const tag = { ...TAG, launch };
    expect(readSeatTag(writeSeatTag(tag))).toEqual({ ok: true, value: tag });
  });
});

test("a malformed launch field refuses the tag instead of guessing", () => {
  const launch = writeSeatTag({ ...TAG, launch: FULL_LAUNCH });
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
    expect({ name, bad, valid: read.ok }).toEqual({ name, bad, valid: false });
  }
});

describe("a seat's classification in its launch tag", () => {
  test("round-trips kind, ephemeral, and tags in the launch tag, including __proto__", () => {
    const tags = Object.fromEntries([
      ["run", "nightly-9"],
      ["__proto__", "safe"],
    ]);
    const classified: SeatLaunch = { ...FULL_LAUNCH, kind: "worker", isEphemeral: true, tags };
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
