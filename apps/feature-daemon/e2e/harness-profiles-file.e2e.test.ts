import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createHarnessProfilesFile } from "#adapters/host-files/harness-profiles-file.adapter.ts";
import { loadDaemonConfig } from "#composition/daemon-config.ts";
import { loadLiveHarnesses } from "#composition/harness-profiles.ts";
import { createTestRoot } from "#composition/test-root.ts";
import { createMemoryLogger, type MemoryLogger, type MemoryLogLine } from "#kernel/logger.memory.ts";
import { createCleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  bootDaemon,
  createRecording,
  type DaemonHome,
  lastSpecOf,
  makeHome,
  type Recording,
  recordingLauncher,
  scriptOf,
  unwrap,
} from "./_harness.ts";

/**
 * The harness profiles file in seatd's root (16-provider-profiles.md section 3), over a booted daemon,
 * through the real socket and the same composition root the daemon runs. The file is read at start and
 * again on each SIGHUP, which the test raises by hand. Only the PTY is a fake, and the log is read from
 * a memory logger in place of standard error.
 */

const FIRST_SIM_PID = 935_000;
/** The wake's answer, as many times as the seats here are started. */
const WAKE_ANSWERS = ["ok\r\n", "ok\r\n", "ok\r\n"];
const FILE_NAME = "harness-profiles.json";
/** A Claude start's arguments begin with the effort's flag and its value; the session flag comes third. */
const SESSION_FLAG_END = 3;

const QUILL = {
  provider: "quill",
  executable: "quill",
  sessions: { pin: ["--session", "{session}"], idFlags: ["--session"] },
};
const INKWELL = { provider: "inkwell", executable: "inkwell" };

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** A daemon home whose provider folder holds the agent CLIs the profiles here name. */
async function homeWithAgents(): Promise<DaemonHome> {
  const home = await makeHome();
  cleanups.add(home.remove);
  await Bun.write(`${home.providerBinDir}/quill`, "");
  await Bun.write(`${home.providerBinDir}/inkwell`, "");
  await Bun.spawn(["chmod", "+x", `${home.providerBinDir}/quill`, `${home.providerBinDir}/inkwell`]).exited;
  return home;
}

function profilesFileOf(home: DaemonHome): string {
  return `${home.rootDir}/${FILE_NAME}`;
}

async function writeProfiles(home: DaemonHome, text: string): Promise<void> {
  await Bun.write(profilesFileOf(home), text);
}

interface Booted {
  readonly daemon: BootedDaemon;
  readonly recording: Recording;
  readonly logger: MemoryLogger;
}

async function boot(home: DaemonHome, options: { readonly harnessProfiles?: string } = {}): Promise<Booted> {
  const recording = createRecording();
  const logger = createMemoryLogger();
  const daemon = await bootDaemon(home, {
    launcher: recordingLauncher(recording, { scriptFor: scriptOf(WAKE_ANSWERS), firstPid: FIRST_SIM_PID }),
    logger,
    ...options,
  });
  cleanups.add(async () => {
    await daemon.stop().catch(() => undefined);
  });
  return { daemon, recording, logger };
}

function linesSaying(logger: MemoryLogger, message: string): readonly MemoryLogLine[] {
  return logger.lines().filter((line) => line.message === message);
}

const NOT_RELOADED = "the harness profiles file was not reloaded; the daemon keeps the profiles it had";
const RELOADED = "reloaded the harness profiles file";

test("a command launches with no profile, and a SIGHUP adds optional session data without touching it", async () => {
  const home = await homeWithAgents();
  const { daemon, recording, logger } = await boot(home);
  unwrap(
    await daemon.host.declare({
      seat: "plain",
      provider: "quill",
      workDir: home.rootDir,
      extraArgs: ["first\nsecond; $(literal)"],
    }),
  );
  unwrap(await daemon.host.start({ seat: "plain" }));
  expect(lastSpecOf(recording, "plain").args).toEqual(["first\nsecond; $(literal)"]);
  await writeProfiles(home, JSON.stringify([QUILL]));
  await daemon.root.signals.reload();
  unwrap(await daemon.host.declare({ seat: "profiled", provider: "quill", workDir: home.rootDir }));
  unwrap(await daemon.host.start({ seat: "profiled" }));
  expect(lastSpecOf(recording, "profiled").args[0]).toBe("--session");
  expect(unwrap(await daemon.host.alive("plain")).isAlive).toBe(true);
  expect(linesSaying(logger, RELOADED)).toHaveLength(1);
  await Bun.file(profilesFileOf(home)).delete();
  await daemon.root.signals.reload();
  unwrap(await daemon.host.declare({ seat: "plain-again", provider: "quill", workDir: home.rootDir }));
  unwrap(await daemon.host.start({ seat: "plain-again" }));
  expect(lastSpecOf(recording, "plain-again").args).toEqual([]);
});

test("a built-in is patched field by field on SIGHUP, including optional UI and future grammar data", async () => {
  const home = await homeWithAgents();
  const { daemon, recording, logger } = await boot(home);
  await writeProfiles(
    home,
    JSON.stringify([
      {
        provider: "claude",
        sessions: { pin: ["--new-session", "{session}"] },
        inputBox: { prompt: ">" },
        future: true,
      },
    ]),
  );
  await daemon.root.signals.reload();
  unwrap(await daemon.host.declare({ seat: "new-claude", provider: "claude", workDir: home.rootDir }));
  unwrap(await daemon.host.start({ seat: "new-claude" }));
  // The start uses the session flag the patched profile names, right after the effort's flag and its value.
  const { args } = lastSpecOf(recording, "new-claude");
  expect(args.slice(0, SESSION_FLAG_END)).toEqual(["--effort", "high", "--new-session"]);
  expect(
    logger.lines().some((line) => line.level === "warn" && line.message.includes("unknown key 'future'")),
  ).toBe(true);
  expect(linesSaying(logger, NOT_RELOADED)).toEqual([]);
});

test("malformed known fields and unreadable files retain the last good catalog", async () => {
  const home = await homeWithAgents();
  await writeProfiles(home, JSON.stringify([QUILL]));
  const { daemon, recording, logger } = await boot(home);
  await writeProfiles(home, JSON.stringify([{ provider: "quill", sessions: { pin: "not argv" } }]));
  await daemon.root.signals.reload();
  unwrap(await daemon.host.declare({ seat: "kept", provider: "quill", workDir: home.rootDir }));
  unwrap(await daemon.host.start({ seat: "kept" }));
  expect(lastSpecOf(recording, "kept").args[0]).toBe("--session");
  await Bun.file(profilesFileOf(home)).delete();
  await Bun.spawn(["mkdir", profilesFileOf(home)]).exited;
  await daemon.root.signals.reload();
  expect(linesSaying(logger, NOT_RELOADED)).toHaveLength(2);
  expect(linesSaying(logger, RELOADED)).toEqual([]);
});

test("a file patch inherits a profile defined in the environment and removal restores it", async () => {
  const home = await homeWithAgents();
  await writeProfiles(
    home,
    JSON.stringify([{ provider: "quill", sessions: { pin: ["--file-session", "{session}"] } }]),
  );
  const { daemon, recording, logger } = await boot(home, {
    harnessProfiles: JSON.stringify([QUILL, INKWELL]),
  });
  unwrap(await daemon.host.declare({ seat: "file", provider: "quill", workDir: home.rootDir }));
  unwrap(await daemon.host.start({ seat: "file" }));
  expect(lastSpecOf(recording, "file").args[0]).toBe("--file-session");
  await writeProfiles(home, "[]");
  await daemon.root.signals.reload();
  unwrap(await daemon.host.declare({ seat: "env", provider: "quill", workDir: home.rootDir }));
  unwrap(await daemon.host.start({ seat: "env" }));
  expect(lastSpecOf(recording, "env").args[0]).toBe("--session");
  expect(
    logger.lines().some((line) => line.level === "warn" && line.message.startsWith("SEATD_HARNESS_PROFILES")),
  ).toBe(true);
});

test("a malformed known field stops startup, while unknown keys alone do not", async () => {
  const home = await homeWithAgents();
  await writeProfiles(home, JSON.stringify([{ provider: "claude", inputBox: { indent: -1 } }]));
  await expect(
    createTestRoot({ rootDir: home.rootDir, providerBinDir: home.providerBinDir }),
  ).rejects.toThrow("inputBox.indent");
  await writeProfiles(home, JSON.stringify([{ provider: "claude", future: true }]));
  const { logger } = await boot(home);
  expect(
    logger.lines().some((line) => line.level === "warn" && line.message.includes("unknown key 'future'")),
  ).toBe(true);
});

for (const endpointEnv of ["PATH", "SEATD_ROOT", "XDG_RUNTIME_DIR", "LD_PRELOAD"]) {
  test(`an undeliverable file endpoint ${endpointEnv} stops startup and keeps the catalog on reload`, async () => {
    const home = await homeWithAgents();
    const invalid = JSON.stringify([{ ...QUILL, endpointEnv }]);
    await writeProfiles(home, invalid);
    await expect(
      createTestRoot({ rootDir: home.rootDir, providerBinDir: home.providerBinDir }),
    ).rejects.toThrow(`endpointEnv '${endpointEnv}'`);
    await writeProfiles(home, JSON.stringify([QUILL]));
    const { daemon, recording, logger } = await boot(home);
    await writeProfiles(home, invalid);
    await daemon.root.signals.reload();
    unwrap(await daemon.host.declare({ seat: "kept-endpoint", provider: "quill", workDir: home.rootDir }));
    unwrap(await daemon.host.start({ seat: "kept-endpoint" }));
    expect(lastSpecOf(recording, "kept-endpoint").args[0]).toBe("--session");
    expect(linesSaying(logger, NOT_RELOADED)).toHaveLength(1);
    expect(linesSaying(logger, RELOADED)).toEqual([]);
  });
}

test("file endpoint validation shares the configured denylist through initial load and reload", async () => {
  const home = await homeWithAgents();
  const config = loadDaemonConfig({
    env: Object.fromEntries([
      ["HOME", home.dir],
      ["SEATD_ROOT", home.rootDir],
      ["SEATD_ENV_DENYLIST", '["QUILL_*"]'],
    ]),
    pid: process.pid,
    cwd: home.dir,
    execPath: process.execPath,
    findLegacyProof: () => ({ kind: "none" }),
    findUserRuntimeDir: () => undefined,
  });
  const deps = {
    fixed: config.harnesses,
    trustSettings: config.trustSettings,
    envDenylist: config.seatLimits.envDenylist,
    file: createHarnessProfilesFile(config.harnessProfilesPath),
  };
  const denied = JSON.stringify([{ ...QUILL, endpointEnv: "QUILL_BASE_URL" }]);
  await writeProfiles(home, denied);
  expect(await loadLiveHarnesses(deps)).toMatchObject({
    ok: false,
    error: expect.stringContaining("QUILL_BASE_URL"),
  });
  await writeProfiles(home, JSON.stringify([QUILL]));
  const live = unwrap(await loadLiveHarnesses(deps));
  await writeProfiles(home, denied);
  expect(await live.reload()).toMatchObject({
    kind: "kept",
    reason: expect.stringContaining("QUILL_BASE_URL"),
  });
  expect(live.catalog.profileOf("quill")?.endpointEnvKey).toBeUndefined();
  await writeProfiles(home, JSON.stringify([{ ...QUILL, endpointEnv: "OPENAI_BASE_URL" }]));
  expect(await live.reload()).toMatchObject({ kind: "reloaded" });
  expect(live.catalog.profileOf("quill")?.endpointEnvKey).toBe("OPENAI_BASE_URL");
});

test("Claude message pacing reloads as a field-by-field patch over its built-in defaults", async () => {
  const home = await makeHome();
  cleanups.add(home.remove);
  const config = loadDaemonConfig({
    env: Object.fromEntries([
      ["HOME", home.dir],
      ["SEATD_ROOT", home.rootDir],
    ]),
    pid: process.pid,
    cwd: home.dir,
    execPath: process.execPath,
    findLegacyProof: () => ({ kind: "none" }),
    findUserRuntimeDir: () => undefined,
  });
  const live = unwrap(
    await loadLiveHarnesses({
      fixed: config.harnesses,
      trustSettings: config.trustSettings,
      file: createHarnessProfilesFile(config.harnessProfilesPath),
      envDenylist: config.seatLimits.envDenylist,
    }),
  );

  expect(live.catalog.profileOf("claude")?.messagePacing).toEqual({
    minIntervalMs: 2000,
    duplicateWindowMs: 30_000,
    maxOutstanding: 1,
  });
  expect(live.catalog.profileOf("claude")?.messageChannel).toBe("claudePeer");

  await writeProfiles(
    home,
    JSON.stringify([{ provider: "claude", messagePacing: { duplicateWindowMs: 45_000 } }]),
  );
  expect(await live.reload()).toMatchObject({ kind: "reloaded" });
  expect(live.catalog.profileOf("claude")?.messagePacing).toEqual({
    minIntervalMs: 2000,
    duplicateWindowMs: 45_000,
    maxOutstanding: 1,
  });

  await writeProfiles(home, JSON.stringify([{ provider: "claude", messagePacing: { maxOutstanding: 2 } }]));
  expect(await live.reload()).toMatchObject({ kind: "reloaded" });
  expect(live.catalog.profileOf("claude")?.messagePacing).toEqual({
    minIntervalMs: 2000,
    duplicateWindowMs: 30_000,
    maxOutstanding: 2,
  });
});
