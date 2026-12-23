import { describe, expect, test } from "bun:test";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { defaults, hostFiles } from "./_provider-trust-filesystem.ts";
import { buildTrustedSearchPath } from "./provider-profiles.policy.ts";
import { buildSeatSearchPath, judgeProvider } from "./provider-trust.policy.ts";
import type { ProviderTrustContext, ProviderTrustSettings, ProviderVerdict } from "./provider-trust.types.ts";

test("profile shells must name installed files in trusted directories, including shell symlinks", () => {
  const ctx = { settings: defaults, files: hostFiles };
  for (const executable of ["/bin/bash", "/bin/sh"]) {
    expect<unknown>(judgeProvider(executable, ctx)).toEqual({ kind: "trusted", executable, isShell: true });
  }
  for (const name of [
    "",
    "python3",
    "/tmp/evil/bash",
    "/opt/homebrew/bin/zsh",
    "/bin/fish",
    "/opt/homebrew/bin/openclaw",
  ]) {
    expect(judgeProvider(name, ctx), name).toEqual({ kind: "notAllowlisted" });
  }
});

test("an allowlist does not make a directory trusted, even for an absolute path", () => {
  const inside = "/srv/providers/claude";
  const outside = "/home/u/.local/bin/claude";
  const settings = {
    ...defaults,
    providerBinDirOverride: "/srv/providers",
    allowlist: [inside, outside, "aider"],
  };
  const ctx = { settings, files: hostFiles };
  expect<unknown>(judgeProvider(inside, ctx)).toEqual({
    kind: "trusted",
    executable: inside,
    isShell: false,
  });
  expect(judgeProvider(outside, ctx)).toEqual({ kind: "notResolvable" });
  expect(judgeProvider("aider", ctx)).toEqual({ kind: "notResolvable" });
});

test("program links keep their spelling, but a login shell behind any link is refused", () => {
  const local = "/opt/linked/openclaw";
  const settings = {
    ...defaults,
    allowlist: ["quill", "Bash", "codex"],
    localHarnessOverride: local,
    providerBinDirOverride: "/srv/providers",
  };
  const ctx = { settings, files: hostFiles };
  expect<unknown>(judgeProvider("codex", ctx)).toEqual({
    kind: "trusted",
    executable: "/srv/providers/codex",
    isShell: false,
  });
  for (const name of ["quill", "Bash", local]) {
    expect(judgeProvider(name, ctx), name).toEqual({ kind: "loginShell" });
  }
});

test("lookup and PATH agree on the override, daemon directory and trusted system directories, in order", () => {
  const daemon = { ...defaults, daemonExecutableDir: "/opt/seatd" };
  const both = { ...daemon, providerBinDirOverride: "/srv/providers" };
  const lookup = (config: ProviderTrustSettings): ProviderVerdict =>
    judgeProvider("claude", { settings: config, files: hostFiles });
  expect(buildTrustedSearchPath({ settings: both, files: hostFiles })).toBe(
    "/srv/providers:/opt/seatd:/usr/bin:/bin:/usr/local/bin",
  );
  expect(lookup(both)).toMatchObject({
    kind: "trusted",
    executable: "/srv/providers/claude",
    isShell: false,
  });
  expect(lookup(daemon)).toMatchObject({
    kind: "trusted",
    executable: "/opt/seatd/claude",
    isShell: false,
  });
  expect(lookup(defaults)).toMatchObject({
    kind: "trusted",
    executable: "/usr/local/bin/claude",
    isShell: false,
  });
  expect(judgeProvider("codex", { settings: daemon, files: hostFiles })).toMatchObject({
    kind: "trusted",
    executable: "/usr/bin/codex",
    isShell: false,
  });
});

describe("provider directory hardening", () => {
  test("noncanonical overrides cannot enter PATH even when the filesystem resolves them", () => {
    const files = { ...hostFiles, isDirectory: (): boolean => true };
    const pathWith = (providerBinDirOverride: string): string =>
      buildTrustedSearchPath({ settings: { ...defaults, providerBinDirOverride }, files });
    const system = "/usr/bin:/bin:/usr/local/bin";
    expect(pathWith("/srv/providers")).toBe(`/srv/providers:${system}`);
    expect(pathWith("srv/providers")).toBe(system);
    expect(pathWith("/srv/./providers")).toBe(system);
    expect(pathWith("/srv/providers/")).toBe(system);
    expect(pathWith("/srv/providers:/tmp")).toBe(system);
  });

  test("writable package trees and missing directories are neither searched nor passed to seats", () => {
    const rejected = {
      ...defaults,
      providerBinDirOverride: "/home/u/.local/bin",
      daemonExecutableDir: "/home/u/.bun/bin",
    };
    const ctx = { settings: rejected, files: hostFiles };
    expect(buildTrustedSearchPath(ctx)).toBe("/usr/bin:/bin:/usr/local/bin");
    expect(judgeProvider("claude", ctx)).toMatchObject({
      kind: "trusted",
      executable: "/usr/local/bin/claude",
      isShell: false,
    });
    expect(
      buildTrustedSearchPath({
        settings: { ...defaults, providerBinDirOverride: "/srv/missing" },
        files: hostFiles,
      }),
    ).toBe("/usr/bin:/bin:/usr/local/bin");
  });
});

describe("profile-restricted launches", () => {
  test("only the currently configured local harness basename is trusted in a system directory", () => {
    const judge = (provider: string, localHarnessBasename: string | undefined): ProviderVerdict =>
      judgeProvider(provider, { settings: { ...defaults, localHarnessBasename }, files: hostFiles });
    const local = "/usr/bin/openclaw";
    const other = "/usr/bin/python3";
    expect(judge(local, defaults.localHarnessBasename)).toMatchObject({
      kind: "trusted",
      executable: local,
      isShell: false,
    });
    expect(judge(other, defaults.localHarnessBasename)).toEqual({ kind: "notAllowlisted" });
    expect(judge(other, "python3")).toMatchObject({ kind: "trusted", executable: other, isShell: false });
    expect(judge(local, undefined)).toEqual({ kind: "notAllowlisted" });
  });

  test("a local harness outside the trusted directory needs the exact trimmed override", () => {
    const local = "/opt/harness/openclaw";
    const configured = { ...defaults, localHarnessOverride: `  ${local}  ` };
    expect(judgeProvider(local, { settings: defaults, files: hostFiles })).toEqual({
      kind: "notAllowlisted",
    });
    expect(judgeProvider(local, { settings: configured, files: hostFiles })).toMatchObject({
      kind: "trusted",
      executable: local,
      isShell: false,
    });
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
