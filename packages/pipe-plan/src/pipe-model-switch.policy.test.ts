import { expect, test } from "bun:test";
import {
  expandHomePath,
  type PipeModelSwitch,
  readWireModelSwitch,
  switchForModel,
} from "./pipe-model-switch.policy.ts";

const SWITCH: PipeModelSwitch = {
  prefix: "claude-antigravity--",
  translator: "/bin/seatd-pipe",
  standInFlag: "--stands-in-for",
};

test("selects the first matching switch, with no switch for a plain model or no model", () => {
  const specific: PipeModelSwitch = {
    ...SWITCH,
    prefix: "claude-antigravity--gem-",
    translator: "/bin/gem",
  };
  const model = "claude-antigravity--gem-4-neon";
  expect(switchForModel([SWITCH, specific], model)).toEqual(SWITCH);
  expect(switchForModel([specific, SWITCH], model)).toEqual(specific);
  expect(switchForModel([SWITCH], "claude-sonnet-4-6")).toBeUndefined();
  expect(switchForModel([SWITCH], undefined)).toBeUndefined();
});

test("expands only home-relative paths and uses one trailing separator", () => {
  expect(expandHomePath("~/.local/bin/seatd-pipe", "/home/agent///")).toBe(
    "/home/agent/.local/bin/seatd-pipe",
  );
  expect(expandHomePath("/bin/seatd-pipe", "/home/agent")).toBe("/bin/seatd-pipe");
});

test("reads the legacy wire form without enforcing profile-only rules", () => {
  const wire = { ...SWITCH, prefix: "a\n", standInFlag: "-", translatorArgs: ["", "\t"] };
  expect(readWireModelSwitch(wire)).toEqual(wire);
  expect(readWireModelSwitch({ ...SWITCH, translatorArgs: [] })).toEqual(SWITCH);
});

test("wire switches need a non-empty prefix, absolute translator and flag", () => {
  for (const key of ["prefix", "translator", "standInFlag"]) {
    const incomplete = Object.fromEntries(Object.entries(SWITCH).filter(([name]) => name !== key));
    expect(readWireModelSwitch(incomplete), key).toBeUndefined();
    expect(readWireModelSwitch({ ...SWITCH, [key]: "" }), key).toBeUndefined();
  }
  expect(readWireModelSwitch({ ...SWITCH, translator: "~/bin/seatd-pipe" })).toBeUndefined();
  expect(readWireModelSwitch({ ...SWITCH, standInFlag: "stand-in" })).toBeUndefined();
});

test("a malformed wire entry cannot fall back to a switch with its arguments stripped", () => {
  expect(readWireModelSwitch(null)).toBeUndefined();
  expect(readWireModelSwitch({ ...SWITCH, translatorArgs: null })).toBeUndefined();
  expect(readWireModelSwitch({ ...SWITCH, translatorArgs: ["--agy", 1] })).toBeUndefined();
});
