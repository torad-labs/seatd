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

test("profile translators must be rooted without parent segments", () => {
  const relative = { ok: false, error: "pipeModelSwitch.translator must be an absolute or ~/ path" } as const;
  expect(readPipeModelSwitch({ ...SWITCH, translator: "splice/gemini/claude" })).toEqual(relative);
  expect(readPipeModelSwitch({ ...SWITCH, translator: "claude" })).toEqual(relative);
  expect(readPipeModelSwitch({ ...SWITCH, translator: "~/../bin/claude" })).toEqual({
    ok: false,
    error: "pipeModelSwitch.translator must be an absolute or ~/ path with no '..' segment",
  });
});

test("a stand-in flag must be a long option without a value", () => {
  const invalid = {
    ok: false,
    error: "pipeModelSwitch.standInFlag must be a long flag, such as '--stands-in-for'",
  } as const;
  expect(readPipeModelSwitch({ ...SWITCH, standInFlag: "stands-in-for" })).toEqual(invalid);
  expect(readPipeModelSwitch({ ...SWITCH, standInFlag: "--stands-in-for=true" })).toEqual(invalid);
});

test("a bad translator argument identifies its own index", () => {
  expect(readPipeModelSwitch({ ...SWITCH, translatorArgs: ["--agy", ""] })).toEqual({
    ok: false,
    error: "pipeModelSwitch.translatorArgs[1] must be a non-empty string with no control characters",
  });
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

test("the profile harness map drops a null harness, keeps inactive defaults off until patched, and merges partial patches", () => {
  const harness = {
    prefixes: [SWITCH.prefix],
    translator: SWITCH.translator,
    standInFlag: "--stands-in-for",
  };
  const inactiveCodex = {
    prefixes: ["claude-oai--"],
    translator: "~/.local/bin/seatd-pipe",
    translatorArgs: ["--codex"],
    standInFlag: "--stands-in-for",
  };
  const file = "~/.splice/state/desktop-harnesses.json";
  expect(
    readPipeHarnessMap({
      file,
      harnesses: { agy: harness, gone: null },
      inactiveHarnesses: { codex: inactiveCodex },
    }),
  ).toEqual({
    ok: true,
    value: { file, program: undefined, families: [], harnesses: { agy: harness } },
  });
  expect(
    readPipeHarnessMap({
      file,
      harnesses: { codex: { translatorArgs: ["--codex", "--codex-bin=/opt/codex"] } },
      inactiveHarnesses: { codex: inactiveCodex },
    }),
  ).toEqual({
    ok: true,
    value: {
      file,
      program: undefined,
      families: [],
      harnesses: {
        codex: { ...inactiveCodex, translatorArgs: ["--codex", "--codex-bin=/opt/codex"] },
      },
    },
  });
  expect(
    readPipeHarnessMap({
      file,
      harnesses: { codex: null },
      inactiveHarnesses: { codex: inactiveCodex },
    }),
  ).toEqual({
    ok: true,
    value: { file, program: undefined, families: [], harnesses: {} },
  });
});
