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
test("only a recognized ACP mode position accepts launcher identity and a successor", () => {
  for (const [label, self, wrapper, head, tail] of [
    ["same executable", SELF, [], [SELF.path, "--agy"], ["--agy-prefix=x", STAND_IN, "--model=m"]],
    ["wrapper", SELF, WRAPPER, [...WRAPPER, SELF.path, "--agy"], [STAND_IN, "--resume=s"]],
    ["multi-call", MULTICALL, [], [MULTICALL.path, "pipe", "--agy"], [STAND_IN]],
    ["other path", SELF, [], ["/elsewhere/seatd-pipe", "--agy"], [STAND_IN]],
    ["no extra arguments", SELF, [], [SELF.path, "--agy"], [STAND_IN]],
  ] as const) {
    const argv = [...head, ...tail];
    const base = { wrapper, self, switches: SWITCHES };
    expect(withLauncherFlags(argv, { ...base, launcher: LAUNCHER, succeeds: SUCCEEDS }), label).toEqual([
      ...head,
      ...FLAGS,
      ...tail,
    ]);
    expect(withLauncherFlags(argv, { ...base, launcher: LAUNCHER }), label).toEqual([
      ...head,
      "--agy-launcher=4141.9000001",
      ...tail,
    ]);
    expect(withLauncherFlags(argv, { ...base, launcher: undefined, succeeds: SUCCEEDS }), label).toEqual(
      argv,
    );
  }
});

test("without ACP in the translator position the launcher's flags must not touch argv", () => {
  for (const { label, argv } of [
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
  ]) {
    expect(
      withLauncherFlags(argv, {
        wrapper: [],
        self: SELF,
        switches: SWITCHES,
        launcher: LAUNCHER,
        succeeds: SUCCEEDS,
      }),
      label,
    ).toEqual(argv);
  }
});

test("the Codex wire is selected by a translator mode, not by an argument of the program", () => {
  expect(nativeAdapterOf([SELF.path, "--codex", STAND_IN], SELF, SWITCHES)).toBe("codex");
  expect(nativeAdapterOf([MULTICALL.path, "pipe", "--codex", STAND_IN], MULTICALL, [])).toBe("codex");
  expect(nativeAdapterOf(["/bin/echo", "--codex"], SELF, SWITCHES)).toBe("claude-stream");
  expect(nativeAdapterOf([SELF.path, "--agy", STAND_IN, "--codex"], SELF, SWITCHES)).toBe("claude-stream");
});
