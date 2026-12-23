import { describe, expect, test } from "bun:test";
import { builtInProfileOf, parseConfiguredProfiles } from "./configured-profile.policy.ts";
import {
  choiceArgs,
  executableToLaunch,
  type LaunchHost,
  seatEnvWithEndpoint,
} from "./harness-launch.policy.ts";

const host: LaunchHost = {
  localHarnessOverride: undefined,
  loginShell: undefined,
  isRegularFile: (): boolean => false,
};

test("a login shell falls back when SHELL is unset or not an absolute path", () => {
  const rule = { kind: "loginShell", fallback: "/bin/sh" } as const;
  for (const loginShell of [undefined, "zsh"]) {
    expect(executableToLaunch(rule, { ...host, loginShell })).toEqual({ ok: true, value: "/bin/sh" });
  }
});

test("a local harness starts at the operator's override path", () => {
  const local = { kind: "localHarness", basename: "openclaw" } as const;
  const localHarnessOverride = "/srv/harness/openclaw";
  expect(executableToLaunch(local, { ...host, localHarnessOverride })).toEqual({
    ok: true,
    value: localHarnessOverride,
  });
});

/** An environment from its entries, the way it is read: variable names are not identifiers. */
function env(...entries: readonly (readonly [string, string])[]): Readonly<Record<string, string>> {
  return Object.fromEntries(entries);
}

describe("the environment a declared seat starts with", () => {
  const daemonEnv = env(["HOME", "/home/m"], ["LANG", "C.UTF-8"]);

  test("a seat's endpoint does not leak to the daemon or to an unconfigured seat", () => {
    const endpoint = "http://127.0.0.1:8080/v1";
    expect(seatEnvWithEndpoint(daemonEnv, { endpoint, envKey: "OPENAI_BASE_URL" })).toEqual(
      env(["HOME", "/home/m"], ["LANG", "C.UTF-8"], ["OPENAI_BASE_URL", endpoint]),
    );
    expect(daemonEnv).toEqual(env(["HOME", "/home/m"], ["LANG", "C.UTF-8"]));
    expect(seatEnvWithEndpoint(daemonEnv, { endpoint: "unix:/run/model.sock", envKey: undefined })).toEqual(
      daemonEnv,
    );
  });
});

describe("the model and effort a declared seat is started with", () => {
  const claude = builtInProfileOf("claude").choiceFlags;

  test("a declared arg that already names the flag wins, and a blank value passes nothing", () => {
    expect(choiceArgs(claude, { model: "haiku", effort: " ", extraArgs: ["--model=sonnet"] })).toEqual([]);
    expect(choiceArgs(claude, { model: "haiku", effort: "low", extraArgs: ["--effort", "high"] })).toEqual([
      "--model",
      "haiku",
    ]);
  });

  test("a word after -- is an operand, so a prompt that looks like a flag does not stand in for the declared one", () => {
    expect(
      choiceArgs(claude, { model: "haiku", effort: undefined, extraArgs: ["--", "--model", "x"] }),
    ).toEqual(["--model", "haiku"]);
    expect(
      choiceArgs(claude, { model: "haiku", effort: undefined, extraArgs: ["--model", "x", "--"] }),
    ).toEqual([]);
  });

  test("a harness that takes no choice flags is told nothing", () => {
    expect(
      choiceArgs(builtInProfileOf("codex").choiceFlags, { model: "o3", effort: "high", extraArgs: [] }),
    ).toEqual([]);
  });
});

describe("the flags a profile names for a seat's model and effort", () => {
  test("a harness that runs the same program under another name takes the same flags with its profile", () => {
    const parsed = parseConfiguredProfiles(
      JSON.stringify([{ provider: "claude-grok", executable: "claude" }]),
    );
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    expect(
      choiceArgs(parsed.value[0]?.choiceFlags, { model: "m", effort: undefined, extraArgs: [] }),
    ).toEqual(["--model", "m"]);
  });

  test("a profile names the flags, and one that is no flag is refused", () => {
    const parsed = parseConfiguredProfiles(
      JSON.stringify([{ provider: "claude", choiceFlags: { model: "--use-model", effort: "-e" } }]),
    );
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    expect(choiceArgs(parsed.value[0]?.choiceFlags, { model: "m", effort: "high", extraArgs: [] })).toEqual([
      "--use-model",
      "m",
      "-e",
      "high",
    ]);
    const refused = parseConfiguredProfiles(
      JSON.stringify([{ provider: "claude", choiceFlags: { model: "model x" } }]),
    );
    expect(refused.ok).toBe(false);
  });
});
