import { expect, test } from "bun:test";
import { readPipeHarnessMap, readPipeModelSwitch, readPipeModelSwitches } from "./pipe-profile.policy.ts";

const SWITCH = {
  prefix: "claude-antigravity--",
  translator: "/home/user/.local/lib/splice/gemini/claude",
  standInFlag: "--stands-in-for",
};

test("reads absolute and home-relative translators, ignoring unknown keys and eliding empty args", () => {
  expect(readPipeModelSwitch({ ...SWITCH, translatorArg: "ignored", translatorArgs: [] })).toEqual({
    ok: true,
    value: SWITCH,
  });
  const homeSwitch = { ...SWITCH, translator: "~/.local/lib/splice/gemini/claude" };
  expect(readPipeModelSwitch(homeSwitch)).toEqual({ ok: true, value: homeSwitch });
});

test.each([
  [
    { ...SWITCH, translator: "splice/gemini/claude" },
    "pipeModelSwitch.translator must be an absolute or ~/ path",
  ],
  [{ ...SWITCH, translator: "claude" }, "pipeModelSwitch.translator must be an absolute or ~/ path"],
  [
    { ...SWITCH, translator: "~/../bin/claude" },
    "pipeModelSwitch.translator must be an absolute or ~/ path with no '..' segment",
  ],
  [
    { ...SWITCH, standInFlag: "stands-in-for" },
    "pipeModelSwitch.standInFlag must be a long flag, such as '--stands-in-for'",
  ],
  [
    { ...SWITCH, standInFlag: "--stands-in-for=true" },
    "pipeModelSwitch.standInFlag must be a long flag, such as '--stands-in-for'",
  ],
  [{ ...SWITCH, prefix: "" }, "pipeModelSwitch.prefix must be a non-empty string with no control characters"],
  [
    { ...SWITCH, translatorArgs: [""] },
    "pipeModelSwitch.translatorArgs[0] must be a non-empty string with no control characters",
  ],
] as const)("rejects an invalid profile switch with its original diagnostic: %j", (raw, error) => {
  expect(readPipeModelSwitch(raw)).toEqual({ ok: false, error });
});

test("a profile list cannot be empty or keep a good entry when another entry is invalid", () => {
  expect(readPipeModelSwitches([])).toEqual({
    ok: false,
    error: "pipeModelSwitches must be a non-empty list of model switches",
  });
  expect(readPipeModelSwitches([SWITCH, {}])).toEqual({
    ok: false,
    error: "pipeModelSwitch.prefix must be a non-empty string with no control characters",
  });
});

test("the profile harness map drops a null harness and keeps the configured launcher", () => {
  const harness = {
    prefixes: [SWITCH.prefix],
    translator: SWITCH.translator,
    standInFlag: SWITCH.standInFlag,
  };
  const file = "~/.splice/state/desktop-harnesses.json";
  expect(readPipeHarnessMap({ file, harnesses: { agy: harness, gone: null } })).toEqual({
    ok: true,
    value: { file, program: undefined, families: [], harnesses: { agy: harness } },
  });
});
