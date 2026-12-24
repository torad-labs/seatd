import { describe, expect, test } from "bun:test";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { defaults, hostFiles } from "./_provider-trust-filesystem.ts";
import { bareNames, localHarnesses, searchRoots, shells, symlinks } from "./_provider-trust-fixtures.ts";
import { buildTrustedSearchPath } from "./provider-profiles.policy.ts";
import { buildSeatSearchPath, judgeProvider } from "./provider-trust.policy.ts";
import type { ProviderTrustContext, ProviderTrustSettings, ProviderVerdict } from "./provider-trust.types.ts";

/** Names every kind of program at once: being named here makes neither a folder nor a login shell trusted. */
const NAMED: ProviderTrustSettings = {
  ...defaults,
  allowlist: ["/srv/providers/claude", "/home/u/.local/bin/claude", "aider", "codex", "quill", "Bash"],
  localHarnessOverride: "/opt/linked/openclaw",
  providerBinDirOverride: "/srv/providers",
};

test("under profiles only trusted programs resolve, regardless of the caller's PATH", () => {
  const env = Object.fromEntries([["PATH", "/tmp/evil:/home/u/.local/bin"]]);
  for (const row of [...bareNames, ...shells, ...localHarnesses, ...searchRoots, ...symlinks]) {
    const ctx = { settings: row.settings, files: hostFiles };
    expect(judgeProvider(row.provider, ctx), row.name).toEqual(row.expected);
    expect(buildSeatSearchPath(ctx, env), row.name).toBe(buildTrustedSearchPath(ctx));
  }
  for (const [provider, verdict] of [
    ["/srv/providers/claude", { kind: "trusted", executable: "/srv/providers/claude", isShell: false }],
    ["codex", { kind: "trusted", executable: "/srv/providers/codex", isShell: false }],
    ["/home/u/.local/bin/claude", { kind: "notResolvable" }],
    ["aider", { kind: "notResolvable" }],
    ["quill", { kind: "loginShell" }],
    ["Bash", { kind: "loginShell" }],
    ["/opt/linked/openclaw", { kind: "loginShell" }],
  ] as const) {
    expect<unknown>(judgeProvider(provider, { settings: NAMED, files: hostFiles }), provider).toEqual(
      verdict,
    );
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

test("a directory is searched and enters PATH only when it exists, is written canonically and no seat can write to it", () => {
  const files = { ...hostFiles, isDirectory: (): boolean => true };
  const system = "/usr/bin:/bin:/usr/local/bin";
  const pathWith = (providerBinDirOverride: string): string =>
    buildTrustedSearchPath({ settings: { ...defaults, providerBinDirOverride }, files });
  expect(pathWith("/srv/providers")).toBe(`/srv/providers:${system}`);
  for (const dir of [
    "srv/providers",
    "/srv/./providers",
    "/srv/providers/",
    "/srv/providers:/tmp",
    "/home/u/.local/bin",
    "/home/u/.bun/bin",
  ]) {
    expect(pathWith(dir), dir).toBe(system);
  }
  const homeTrees = {
    providerBinDirOverride: "/home/u/.local/bin",
    daemonExecutableDir: "/home/u/.bun/bin",
  };
  for (const [why, dirs, facts] of [
    ["the daemon's own folder in a home tree", { daemonExecutableDir: "/home/u/.bun/bin" }, files],
    ["a missing daemon folder", { daemonExecutableDir: "/srv/missing" }, hostFiles],
    ["a missing override", { providerBinDirOverride: "/srv/missing" }, hostFiles],
    ["both in home trees", homeTrees, hostFiles],
  ] as const) {
    const ctx = { settings: { ...defaults, ...dirs }, files: facts };
    expect(buildTrustedSearchPath(ctx), why).toBe(system);
    expect<unknown>(judgeProvider("claude", ctx), why).toEqual({
      kind: "trusted",
      executable: "/usr/local/bin/claude",
      isShell: false,
    });
  }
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
  test("generic lookup honors program paths and searches the same PATH that the child receives", () => {
    const cwd = parseAbsolutePath("/home/u/.local/bin");
    if (!cwd.ok) {
      throw new Error("test cwd must be absolute");
    }
    const env = Object.fromEntries([["PATH", "/srv/providers:/bin"]]);
    const launch = { workDir: workDir.value, env };
    const empty = { workDir: cwd.value, env: Object.fromEntries([["PATH", ""]]) };
    const seatPath = "/usr/local/bin:/usr/bin";
    const override = { ...context, settings: { ...settings, seatPath } };
    expect(buildSeatSearchPath(context, env)).toBe("/srv/providers:/bin");
    expect(buildSeatSearchPath(override, env)).toBe(seatPath);
    for (const [why, program, ctx, options, executable] of [
      ["plain", "python3", context, undefined, "/usr/bin/python3"],
      ["user PATH", "claude", context, undefined, "/home/u/.local/bin/claude"],
      ["absolute", "/opt/homebrew/bin/aider", context, undefined, "/opt/homebrew/bin/aider"],
      ["home path", "/home/u/.local/bin/claude", context, undefined, "/home/u/.local/bin/claude"],
      [
        "relative",
        ".local/bin/claude",
        context,
        { workDir: workDir.value, env: {} },
        "/home/u/.local/bin/claude",
      ],
      ["symlink", "/srv/providers/quill", context, undefined, "/srv/providers/quill"],
      ["caller", "claude", context, launch, "/srv/providers/claude"],
      ["override", "claude", override, launch, "/usr/local/bin/claude"],
      ["empty PATH", "claude", context, empty, "/home/u/.local/bin/claude"],
    ] as const) {
      expect<unknown>(judgeProvider(program, ctx, options), why).toEqual({
        kind: "trusted",
        executable,
        isShell: false,
      });
    }
  });

  test("a file on PATH that cannot be executed is passed over for the next one that can", () => {
    const files = { ...hostFiles, isExecutableFile: (path: string): boolean => path === "/usr/bin/claude" };
    const ctx = { ...context, files };
    const env = Object.fromEntries([["PATH", "/srv/providers:/usr/bin"]]);
    for (const [whose, launch] of [
      ["the daemon's PATH", undefined],
      ["the caller's PATH", { workDir: workDir.value, env }],
    ] as const) {
      expect<unknown>(judgeProvider("claude", ctx, launch), whose).toEqual({
        kind: "trusted",
        executable: "/usr/bin/claude",
        isShell: false,
      });
    }
    expect(judgeProvider("python3", ctx)).toEqual({ kind: "notResolvable" });
  });
});
