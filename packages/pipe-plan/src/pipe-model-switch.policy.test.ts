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
  const specific: PipeModelSwitch = { ...SWITCH, prefix: "claude-antigravity--gem-" };
  const model = "claude-antigravity--gem-4-neon";
  expect(switchForModel([SWITCH, specific], model)).toBe(SWITCH);
  expect(switchForModel([specific, SWITCH], model)).toBe(specific);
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

test.each([
  [null],
  [[]],
  [{ ...SWITCH, prefix: "" }],
  [{ ...SWITCH, translator: undefined }],
  [{ ...SWITCH, translator: "~/bin/seatd-pipe" }],
  [{ ...SWITCH, standInFlag: "stand-in" }],
  [{ ...SWITCH, translatorArgs: null }],
  [{ ...SWITCH, translatorArgs: ["--acp", 1] }],
] as const)("ignores an incomplete or malformed wire entry: %j", (raw) => {
  expect(readWireModelSwitch(raw)).toBeUndefined();
});
