import { expect, test } from "bun:test";
import { PIPE_USAGE } from "../pipe/pipe-options.policy.ts";
import { parseCheckArgs } from "./check-args.policy.ts";

/*
 * `seatd-pipe --check`'s words. This protects that a person's run, an installer's and a session's are told apart,
 * that a value flag takes its value either way it is written, and that a word the command cannot use is refused
 * with the usage instead of starting an agent conversation on a guess.
 */

test("a command checks all agents by default and honors the selected agent, paths and trigger", () => {
  const defaults = {
    isStatus: false,
    isJson: false,
    target: undefined,
    keep: undefined,
    root: undefined,
    answer: undefined,
    trigger: "command",
  } as const;
  expect(parseCheckArgs([])).toEqual({ ok: true, args: defaults });
  expect(parseCheckArgs(["agy", "--json", "--keep=/tmp/run", "--root", "/tmp/root"])).toEqual({
    ok: true,
    args: { ...defaults, target: "agy", isJson: true, keep: "/tmp/run", root: "/tmp/root" },
  });
  expect(parseCheckArgs(["--trigger", "install"])).toEqual({
    ok: true,
    args: { ...defaults, trigger: "install" },
  });
  expect(parseCheckArgs(["--trigger=agentChange"])).toEqual({
    ok: true,
    args: { ...defaults, trigger: "agentChange" },
  });
});

test("read-only switches select the kept answer or the status advertised to doctor", () => {
  expect(parseCheckArgs(["--answer", "/tmp/run/kept", "--json"])).toMatchObject({
    ok: true,
    args: { isStatus: false, isJson: true, answer: "/tmp/run/kept" },
  });
  expect(parseCheckArgs(["--status", "--json"])).toMatchObject({
    ok: true,
    args: { isStatus: true, isJson: true },
  });
  expect(PIPE_USAGE).toContain("seatd-pipe --check --status");
});

test("an unknown flag or trigger, a flag missing its value, or two names are refused with the usage", () => {
  for (const args of [["--jsn"], ["--trigger", "boot"], ["--keep"], ["agy", "antigravity"]]) {
    const parsed = parseCheckArgs(args);

    expect(parsed.ok, JSON.stringify(args)).toBe(false);
    expect(JSON.stringify(parsed), JSON.stringify(args)).toContain("usage: seatd-pipe --check");
  }
});
