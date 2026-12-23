import { describe, expect, test } from "bun:test";
import { CODEX_PROFILE } from "./codex.policy.ts";

const START_DIR = "/home/m/start";
const CODEX = "/usr/local/bin/codex";

const CHECKOUT = "/srv/checkout";

function rootOf(...args: readonly string[]): string | undefined {
  return CODEX_PROFILE.workDirOf({ executable: CODEX, workDir: START_DIR, args });
}

test("every spelling of the root agrees on either side of exec; conflicting roots never win by position", () => {
  for (const args of [
    ["-C", CHECKOUT],
    [`-C${CHECKOUT}`],
    [`-C=${CHECKOUT}`],
    ["--cd", CHECKOUT],
    [`--cd=${CHECKOUT}`],
  ]) {
    expect(rootOf(...args)).toBe(CHECKOUT);
    expect(rootOf("exec", ...args, "resume", "earlier-session")).toBe(CHECKOUT);
    expect(rootOf(...args, "exec", `--cd=${CHECKOUT}`)).toBe(CHECKOUT);
    expect(rootOf(...args, "exec", "--cd=/srv/other")).toBeUndefined();
  }
});

test("relative roots use one joining slash without normalizing dot segments", () => {
  const args = ["--cd=../checkout"];
  const expected = `${START_DIR}/../checkout`;
  expect(rootOf(...args)).toBe(expected);
  expect(CODEX_PROFILE.workDirOf({ executable: CODEX, workDir: `${START_DIR}/`, args })).toBe(expected);
});

test("unresolved roots never fall back to the starting directory, even with a worktree", () => {
  const unresolved = [
    ["-C"],
    ["--cd", "--model", "gpt-5"],
    ["--cd="],
    ["-C", "~/checkout"],
    ["-C", CHECKOUT, "--worktree"],
    ["exec", "--worktree=x"],
  ];
  expect(unresolved.filter((args) => rootOf(...args) !== undefined)).toEqual([]);
});

test("profile or other option values named like exec do not make the following session headless", () => {
  expect(rootOf("--profile", "e", "fork", "existing-session")).toBeUndefined();
  expect(rootOf("-p", "exec", "resume", "existing-session")).toBeUndefined();
  expect(rootOf("-m", "e", "-c", "exec", "fork")).toBeUndefined();
  expect(rootOf("-p", "e", "e", "fork", "existing-session")).toBe(START_DIR);
});

test("only a positional fork makes the checkout ambiguous, and an explicit root resolves it", () => {
  const fork = ["fork", "existing-session"];
  expect(rootOf("-i", "a.png", "b.png", ...fork)).toBe(START_DIR);
  for (const prefix of [["--image=a.png"], ["hello"]]) {
    expect(rootOf(...prefix, ...fork)).toBeUndefined();
    expect(rootOf(...prefix, ...fork, "-C", CHECKOUT)).toBe(CHECKOUT);
  }
});

test("unknown options do not move a seat but can hide an interactive resume", () => {
  const args = ["--unknown-option", "-m", "gpt-5"];
  expect(rootOf(...args)).toBe(START_DIR);
  expect(rootOf(...args, "exec", "resume", "existing-session")).toBeUndefined();

  expect(rootOf("--cdx=/srv/checkout", "exec", "--", "-C", CHECKOUT)).toBe(START_DIR);
});

describe("a codex seat's sessions", () => {
  const { sessions } = CODEX_PROFILE;

  test("a fresh start leaves unknown flags intact, without pinning a session", () => {
    const args = ["--future-switch", "--future-value", "01a13432-bddb-7501-9a6b-1221e5206dcc"];
    expect(sessions.freshStart(args, () => "unused")).toEqual({
      extraArgs: args,
      runningSessionId: undefined,
    });
    expect(sessions.isRunningSessionAsked).toBe(true);
    expect(sessions.argsKeptOnResume(args)).toEqual(args);
  });

  test("a resume with no id, or a blank one, would only open the picker and is refused", () => {
    for (const sessionId of [undefined, "   "]) {
      expect(sessions.resume?.(sessionId)).toEqual({
        ok: false,
        error: "picker-only resume is not automatable",
      });
    }
  });
});
