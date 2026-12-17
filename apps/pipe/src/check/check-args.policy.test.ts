import { expect, test } from "bun:test";
import { PIPE_USAGE } from "../pipe/pipe-options.policy.ts";
import { parseCheckArgs } from "./check-args.policy.ts";

/*
 * `seatd-pipe --check`'s words. This protects that a person's run, an installer's and a session's are told apart,
 * that a value flag takes its value either way it is written, and that a word the command cannot use is refused
 * with the usage instead of starting an agent conversation on a guess.
 */

test("a bare check is the person's own run of every check", () => {
  expect(parseCheckArgs([])).toEqual({
    ok: true,
    args: {
      isStatus: false,
      isJson: false,
      target: undefined,
      keep: undefined,
      root: undefined,
      answer: undefined,
      trigger: "command",
    },
  });
});

test("a named check, JSON, a kept run and a root, each value written either way", () => {
  const parsed = parseCheckArgs(["agy", "--json", "--keep=/tmp/run", "--root", "/tmp/root"]);

  expect(parsed).toEqual({
    ok: true,
    args: {
      isStatus: false,
      isJson: true,
      target: "agy",
      keep: "/tmp/run",
      root: "/tmp/root",
      answer: undefined,
      trigger: "command",
    },
  });
});

test("an installer's and a session's starts are named by --trigger", () => {
  expect(parseCheckArgs(["--trigger", "install"])).toMatchObject({ ok: true, args: { trigger: "install" } });
  expect(parseCheckArgs(["--trigger=agentChange"])).toMatchObject({
    ok: true,
    args: { trigger: "agentChange" },
  });
});

test("a kept run is answered again by --answer, without running a check", () => {
  expect(parseCheckArgs(["--answer", "/tmp/run/kept", "--json"])).toMatchObject({
    ok: true,
    args: { isStatus: false, isJson: true, answer: "/tmp/run/kept" },
  });
});

test("status is read without running a check", () => {
  expect(parseCheckArgs(["--status", "--json"])).toMatchObject({
    ok: true,
    args: { isStatus: true, isJson: true },
  });
});

test("an unknown flag or trigger, a flag missing its value, or two names are refused with the usage", () => {
  for (const args of [["--jsn"], ["--trigger", "boot"], ["--keep"], ["agy", "antigravity"]]) {
    const parsed = parseCheckArgs(args);

    expect(parsed.ok).toBe(false);
    expect(JSON.stringify(parsed)).toContain("usage: seatd-pipe --check");
  }
});

test("the launcher's usage offers the checks' status, which is how seatd doctor knows it may ask", () => {
  expect(PIPE_USAGE).toContain("seatd-pipe --check --status");
});
