import { describe, expect, test } from "bun:test";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { defaults, hostFiles } from "./_provider-trust-filesystem.ts";
import { rows } from "./_provider-trust-fixtures.ts";
import { buildTrustedSearchPath } from "./provider-profiles.policy.ts";
import { buildSeatSearchPath, judgeProvider } from "./provider-trust.policy.ts";
import type { ProviderTrustContext, ProviderTrustSettings } from "./provider-trust.types.ts";

describe("provider trust policy", () => {
  for (const row of rows) {
    test(`${row.name}`, () => {
      expect(judgeProvider(row.provider, { settings: row.settings, files: hostFiles })).toEqual(row.expected);
    });
  }

  test("the seat's PATH lists the override, the daemon's folder, then the trusted directories", () => {
    const settings = {
      ...defaults,
      providerBinDirOverride: "/srv/providers",
      daemonExecutableDir: "/opt/seatd",
    };
    expect(buildTrustedSearchPath({ settings, files: hostFiles })).toBe(
      "/srv/providers:/opt/seatd:/usr/bin:/bin:/usr/local/bin",
    );
  });

  test("the seat's PATH drops a rejected override", () => {
    const settings = { ...defaults, providerBinDirOverride: "/home/u/.local/bin" };
    expect(buildTrustedSearchPath({ settings, files: hostFiles })).toBe("/usr/bin:/bin:/usr/local/bin");
  });

  test("SEATD_EXEC_POLICY=profiles ignores caller PATH and uses trusted directories unless SEATD_SEAT_PATH overrides it", () => {
    const profileCtx: ProviderTrustContext = {
      settings: { ...defaults, execPolicy: "profiles", providerBinDirOverride: "/srv/providers" },
      files: hostFiles,
    };
    const callerEnv = Object.fromEntries([["PATH", "/tmp/attacker:/usr/bin"]]);
    expect(buildSeatSearchPath(profileCtx, callerEnv)).toBe("/srv/providers:/usr/bin:/bin:/usr/local/bin");
    const withSeatPath: ProviderTrustContext = {
      settings: { ...profileCtx.settings, seatPath: "/usr/local/bin:/usr/bin" },
      files: hostFiles,
    };
    expect(buildSeatSearchPath(withSeatPath, callerEnv)).toBe("/usr/local/bin:/usr/bin");
  });
});

const settings: ProviderTrustSettings = {
  ...defaults,
  execPolicy: undefined,
  searchPath: "/home/u/.local/bin:/usr/bin:/bin",
};
const context: ProviderTrustContext = { settings, files: hostFiles };
const workDir = parseAbsolutePath("/home/u");
if (!workDir.ok) {
  throw new Error("test workDir must be absolute");
}

describe("generic PTY program resolution", () => {
  test("a program needs no profile and user-writable PATH entries are searched in order", () => {
    expect(judgeProvider("python3", context)).toMatchObject({
      kind: "trusted",
      executable: "/usr/bin/python3",
    });
    expect(judgeProvider("claude", context)).toMatchObject({
      kind: "trusted",
      executable: "/home/u/.local/bin/claude",
    });
  });

  test("absolute paths and relative paths run without profile or directory restrictions", () => {
    expect(judgeProvider("/opt/homebrew/bin/aider", context)).toMatchObject({
      kind: "trusted",
      executable: "/opt/homebrew/bin/aider",
    });
    expect(judgeProvider(".local/bin/claude", context, { workDir: workDir.value, env: {} })).toMatchObject({
      kind: "trusted",
      executable: "/home/u/.local/bin/claude",
    });
    expect(judgeProvider("/srv/providers/quill", context)).toMatchObject({ kind: "trusted", isShell: false });
  });

  test("caller PATH controls lookup and the operator override wins for lookup and child PATH", () => {
    const env = Object.fromEntries([["PATH", "/srv/providers:/bin"]]);
    const launch = { workDir: workDir.value, env };
    expect(judgeProvider("claude", context, launch)).toMatchObject({
      kind: "trusted",
      executable: "/srv/providers/claude",
    });
    const override = { ...context, settings: { ...settings, seatPath: "/usr/local/bin:/usr/bin" } };
    expect(buildSeatSearchPath(override, env)).toBe("/usr/local/bin:/usr/bin");
    expect(judgeProvider("claude", override, launch)).toMatchObject({
      kind: "trusted",
      executable: "/usr/local/bin/claude",
    });
  });

  test("an empty PATH entry searches the requested working directory", () => {
    const cwd = parseAbsolutePath("/home/u/.local/bin");
    if (!cwd.ok) {
      throw new Error("test cwd must be absolute");
    }
    expect(
      judgeProvider("claude", context, { workDir: cwd.value, env: Object.fromEntries([["PATH", ""]]) }),
    ).toMatchObject({
      kind: "trusted",
      executable: "/home/u/.local/bin/claude",
    });
  });

  test("a nonexecutable PATH entry is skipped before the next executable", () => {
    const files = { ...hostFiles, isExecutableFile: (path: string): boolean => path === "/usr/bin/python3" };
    const ctx = { ...context, files };
    expect(
      judgeProvider("python3", ctx, {
        workDir: workDir.value,
        env: Object.fromEntries([["PATH", "/work:/usr/bin"]]),
      }),
    ).toMatchObject({ kind: "trusted", executable: "/usr/bin/python3" });
    expect(judgeProvider("claude", ctx)).toEqual({ kind: "notResolvable" });
  });
});
