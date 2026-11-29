import { describe, expect, test } from "bun:test";
import { builtInProfileOf, parseConfiguredProfiles } from "./configured-profile.policy.ts";
import {
  choiceArgs,
  executableToLaunch,
  type LaunchHost,
  seatEnvWithEndpoint,
} from "./harness-launch.policy.ts";

/** A host whose regular files are these paths and nothing else, with no override and no `SHELL`. */
function hostWith(...paths: string[]): LaunchHost {
  return {
    localHarnessOverride: undefined,
    loginShell: undefined,
    isRegularFile: (path: string): boolean => paths.includes(path),
  };
}

const LOCAL = { kind: "localHarness", basename: "openclaw" } as const;
describe("the executable a declared seat starts as", () => {
  test("a bare name is started as it is, for trust to resolve from its own directories", () => {
    expect(executableToLaunch({ kind: "bareName", name: "claude" }, hostWith())).toEqual({
      ok: true,
      value: "claude",
    });
  });

  test("a login shell is the daemon's SHELL when that is an absolute path", () => {
    const host = { ...hostWith(), loginShell: "/usr/bin/zsh" };
    expect(executableToLaunch({ kind: "loginShell", fallback: "/bin/sh" }, host)).toEqual({
      ok: true,
      value: "/usr/bin/zsh",
    });
  });

  test("a login shell falls back when SHELL is unset or not an absolute path", () => {
    for (const loginShell of [undefined, "zsh"]) {
      expect(
        executableToLaunch({ kind: "loginShell", fallback: "/bin/sh" }, { ...hostWith(), loginShell }),
      ).toEqual({ ok: true, value: "/bin/sh" });
    }
  });
});

describe("the local harness a local seat starts as", () => {
  test("the operator's configured path wins over anything installed", () => {
    const host = { ...hostWith("/usr/bin/openclaw"), localHarnessOverride: "/srv/harness/openclaw" };
    expect(executableToLaunch(LOCAL, host)).toEqual({ ok: true, value: "/srv/harness/openclaw" });
  });

  test("without an override the executable resolver uses the caller's PATH", () => {
    expect(executableToLaunch(LOCAL, hostWith("/home/m/.local/bin/openclaw"))).toEqual({
      ok: true,
      value: "openclaw",
    });
    expect(executableToLaunch(LOCAL, hostWith())).toEqual({ ok: true, value: "openclaw" });
  });
});

/** An environment from its entries, the way it is read: variable names are not identifiers. */
function env(...entries: readonly (readonly [string, string])[]): Readonly<Record<string, string>> {
  return Object.fromEntries(entries);
}

describe("the environment a declared seat starts with", () => {
  const daemonEnv = env(["HOME", "/home/m"], ["LANG", "C.UTF-8"]);

  test("a seat's endpoint reaches its harness in its profile's variable beside the daemon's own", () => {
    expect(
      seatEnvWithEndpoint(daemonEnv, { endpoint: "http://127.0.0.1:8080/v1", envKey: "OPENAI_BASE_URL" }),
    ).toEqual(env(["HOME", "/home/m"], ["LANG", "C.UTF-8"], ["OPENAI_BASE_URL", "http://127.0.0.1:8080/v1"]));
  });

  test("a seat with no endpoint, or a profile that takes none, starts with the daemon's variables alone", () => {
    expect(seatEnvWithEndpoint(daemonEnv, { endpoint: undefined, envKey: "OPENAI_BASE_URL" })).toEqual(
      daemonEnv,
    );
    expect(seatEnvWithEndpoint(daemonEnv, { endpoint: "unix:/run/model.sock", envKey: undefined })).toEqual(
      daemonEnv,
    );
  });

  test("the daemon's own environment is never changed by a seat's endpoint", () => {
    seatEnvWithEndpoint(daemonEnv, { endpoint: "unix:/run/model.sock", envKey: "OPENAI_BASE_URL" });
    expect(daemonEnv).toEqual(env(["HOME", "/home/m"], ["LANG", "C.UTF-8"]));
  });
});

describe("the model and effort a declared seat is started with", () => {
  const claude = builtInProfileOf("claude").choiceFlags;

  test("a Claude seat is told both as flags, ahead of its declared args", () => {
    expect(choiceArgs(claude, { model: "haiku", effort: "low", extraArgs: ["--session-id", "s1"] })).toEqual([
      "--model",
      "haiku",
      "--effort",
      "low",
    ]);
  });

  test("a declared arg that already names the flag wins, and a blank value passes nothing", () => {
    expect(choiceArgs(claude, { model: "haiku", effort: " ", extraArgs: ["--model=sonnet"] })).toEqual([]);
    expect(choiceArgs(claude, { model: "haiku", effort: "low", extraArgs: ["--effort", "high"] })).toEqual([
      "--model",
      "haiku",
    ]);
    expect(choiceArgs(claude, { model: undefined, effort: undefined, extraArgs: [] })).toEqual([]);
  });

  test("a word after -- is an operand, so a prompt that looks like a flag does not stand in for the declared one", () => {
    expect(
      choiceArgs(claude, { model: "haiku", effort: undefined, extraArgs: ["--", "--model", "x"] }),
    ).toEqual(["--model", "haiku"]);
    expect(
      choiceArgs(claude, { model: "haiku", effort: undefined, extraArgs: ["--model", "x", "--"] }),
    ).toEqual([]);
  });

  test("a harness that takes no such flags, or a provider with no profile, is told nothing", () => {
    expect(
      choiceArgs(builtInProfileOf("codex").choiceFlags, { model: "o3", effort: "high", extraArgs: [] }),
    ).toEqual([]);
    expect(choiceArgs(undefined, { model: "o3", effort: "high", extraArgs: [] })).toEqual([]);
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
    expect(parsed.value[0]?.choiceFlags).toEqual({ model: "--model", effort: "--effort" });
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
    expect(parsed.value[0]?.choiceFlags).toEqual({ model: "--use-model", effort: "-e" });
    const refused = parseConfiguredProfiles(
      JSON.stringify([{ provider: "claude", choiceFlags: { model: "model x" } }]),
    );
    expect(refused.ok).toBe(false);
  });
});
