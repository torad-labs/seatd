import { expect, test } from "bun:test";
import type { PipeModelSwitch } from "@seatd/protocol/verb-pipe-seat-results";
import { nativeAdapterOf, withLauncherFlags } from "./pipe-model-launch.policy.ts";

/*
 * Where a launcher puts what it says to an `agy` translator (`acp/acp-launcher-identity.policy.ts`): among the
 * translator's own flags, right after its mode flag, so the translator reads it before the stood-in program's
 * arguments begin. Any other program's arguments are left exactly as they are: a flag it does not know is not its to
 * be given.
 */

const LAUNCHER = { pid: 4141, start: "9000001" };
const SUCCEEDS = "session-a";
const FLAGS = ["--agy-launcher=4141.9000001", "--agy-succeeds=session-a"];
const SELF = { path: "/opt/seatd/seatd-pipe", leadingArgs: [] };
/** A launcher that is one program of a multi-call binary: its translator is that binary with a leading word. */
const MULTICALL = { path: "/opt/seatd/seatd", leadingArgs: ["pipe"] };
const WRAPPER = ["systemd-run", "--scope", "--"];
const STAND_IN = "--stands-in-for=/usr/bin/claude";

function switchOf(translator: string): PipeModelSwitch {
  return { prefix: "claude-antigravity--", translator, standInFlag: "--stands-in-for" };
}

const SWITCHES = [switchOf(SELF.path)];

test.each([
  {
    label: "the launcher's own translator",
    argv: [SELF.path, "--agy", "--agy-prefix=x", STAND_IN, "--model=m"],
    self: SELF,
    wrapper: [],
    told: [SELF.path, "--agy", ...FLAGS, "--agy-prefix=x", STAND_IN, "--model=m"],
  },
  {
    label: "a translator behind a containment wrapper",
    argv: [...WRAPPER, SELF.path, "--agy", STAND_IN, "--resume=s"],
    self: SELF,
    wrapper: WRAPPER,
    told: [...WRAPPER, SELF.path, "--agy", ...FLAGS, STAND_IN, "--resume=s"],
  },
  {
    label: "a translator that is one program of a multi-call binary",
    argv: [MULTICALL.path, "pipe", "--agy", STAND_IN],
    self: MULTICALL,
    wrapper: [],
    told: [MULTICALL.path, "pipe", "--agy", ...FLAGS, STAND_IN],
  },
  {
    label: "a translator a profile names by another path",
    argv: ["/elsewhere/seatd-pipe", "--agy", STAND_IN],
    self: SELF,
    wrapper: [],
    told: ["/elsewhere/seatd-pipe", "--agy", ...FLAGS, STAND_IN],
  },
] as const)("$label is told right after its mode flag", (given) => {
  expect(
    withLauncherFlags(given.argv, {
      wrapper: given.wrapper,
      self: given.self,
      switches: SWITCHES,
      launcher: LAUNCHER,
      succeeds: SUCCEEDS,
    }),
  ).toEqual(given.told);
});

test.each([
  { label: "the plain program", argv: ["/usr/bin/claude", "--model=m", "--resume=s"] },
  // A flag of the same name on a program that is no translator is that program's own.
  {
    label: "a plain program with a flag named as the mode is",
    argv: ["/usr/bin/claude", "--agy", "--model=m"],
  },
  { label: "a Codex translator", argv: [SELF.path, "--codex", STAND_IN, "--model=m"] },
  {
    label: "a translator whose mode flag is not where its mode is read",
    argv: [SELF.path, "--verbose", "--agy"],
  },
  { label: "a wrapper alone", argv: [...WRAPPER] },
])("$label is told nothing: its arguments are as they were", ({ argv }) => {
  expect(
    withLauncherFlags(argv, {
      wrapper: [],
      self: SELF,
      switches: SWITCHES,
      launcher: LAUNCHER,
      succeeds: SUCCEEDS,
    }),
  ).toEqual(argv);
});

test("a launcher that could not read its own start says nothing, of itself or of what it succeeds", () => {
  const argv = [SELF.path, "--agy", STAND_IN];
  expect(
    withLauncherFlags(argv, {
      wrapper: [],
      self: SELF,
      switches: SWITCHES,
      launcher: undefined,
      succeeds: SUCCEEDS,
    }),
  ).toEqual(argv);
});

test("a launcher that succeeds nothing says only who it is", () => {
  expect(
    withLauncherFlags([SELF.path, "--agy", STAND_IN], {
      wrapper: [],
      self: SELF,
      switches: SWITCHES,
      launcher: LAUNCHER,
    }),
  ).toEqual([SELF.path, "--agy", "--agy-launcher=4141.9000001", STAND_IN]);
});

test("the Codex wire is selected by a translator mode, not by an argument of the program", () => {
  expect(nativeAdapterOf([SELF.path, "--codex", STAND_IN], SELF, SWITCHES)).toBe("codex");
  expect(nativeAdapterOf([MULTICALL.path, "pipe", "--codex", STAND_IN], MULTICALL, [])).toBe("codex");
  expect(nativeAdapterOf(["/bin/echo", "--codex"], SELF, SWITCHES)).toBe("claude-stream");
  expect(nativeAdapterOf([SELF.path, "--agy", STAND_IN, "--codex"], SELF, SWITCHES)).toBe("claude-stream");
});
