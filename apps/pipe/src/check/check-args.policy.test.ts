import { expect, test } from "bun:test";
import { PIPE_USAGE } from "../pipe/pipe-options.policy.ts";
import { parseCheckArgs } from "./check-args.policy.ts";
import { ALL_QUESTION_IDS } from "./check-questions.policy.ts";

/*
 * `seatd-pipe --check`'s words. This protects that a person's run, an installer's and a session's are told apart,
 * that a value flag takes its value either way it is written, that `--only` asks the questions named and no other,
 * and that a word the command cannot use, a question's name that is none included, is refused with the usage (and the
 * questions there are) instead of starting an agent conversation on a guess.
 */

test("a command checks all agents by default and honors the selected agent, questions, paths and trigger", () => {
  const defaults = {
    isStatus: false,
    isJson: false,
    target: undefined,
    keep: undefined,
    root: undefined,
    answer: undefined,
    trigger: "command",
    only: undefined,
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
  expect(parseCheckArgs(["agy", "--only", "model-change-mid-turn, send-now"])).toEqual({
    ok: true,
    args: { ...defaults, target: "agy", only: ["send-now", "model-change-mid-turn"] },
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

test("an unknown flag, trigger or question, a flag missing its value, or two names are refused with the usage", () => {
  const refused = [["--jsn"], ["--trigger", "boot"], ["--keep"], ["agy", "antigravity"], ["--only=sendnow"]];
  for (const args of refused) {
    const parsed = parseCheckArgs(args);

    expect(parsed.ok, JSON.stringify(args)).toBe(false);
    expect(JSON.stringify(parsed), JSON.stringify(args)).toContain("usage: seatd-pipe --check");
  }
  const unknown = JSON.stringify(parseCheckArgs(["--only", "send-now,sendnow,held"]));

  expect(unknown).toContain("--only names no question");
  expect(unknown).toContain("sendnow");
  expect(unknown).toContain(`the questions are ${ALL_QUESTION_IDS.join(", ")}`);
});
