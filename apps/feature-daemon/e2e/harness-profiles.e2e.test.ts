import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { claudeProjectSlug } from "#adapters/transcripts/_claude-project-slug.ts";
import { createTestRoot } from "#composition/test-root.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { awaitDelivery, awaitSeatGone } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  bootDaemon,
  createRecording,
  type DaemonHome,
  drive,
  lastSpecOf,
  makeHome,
  type Recording,
  recordingLauncher,
  scriptOf,
  unwrap,
} from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

/**
 * Harness profiles the operator configures (16-provider-profiles.md section 3), over a booted daemon,
 * through the real socket and the same composition root the daemon runs. Only the PTY is a fake: sim
 * seats play a script, and a recording launcher keeps the spec each seat was started with.
 */

const FIRST_SIM_PID = 930_000;
const LOOPBACK_ENDPOINT = "http://127.0.0.1:8080/v1";
/** The wake's answer, so a started seat settles. */
const WAKE_ANSWER = ["ok\r\n"];
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const PINNED_SESSION_TIMEOUT_MS = 60_000;

/** An agent CLI seatd ships no profile for, which reads its model endpoint from its own variable. */
const QUILL = { provider: "quill", executable: "quill", endpointEnv: "QUILL_BASE_URL" };

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path refused: ${raw}`);
  }
  return parsed.value;
}

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** A daemon home whose provider folder holds `quill` and a login shell, as a careless install could leave it. */
async function homeWithShellBeside(): Promise<DaemonHome> {
  const home = await makeHome();
  cleanups.add(home.remove);
  await Bun.write(`${home.providerBinDir}/quill`, "");
  await Bun.write(`${home.providerBinDir}/bash`, "");
  await Bun.spawn(["chmod", "755", `${home.providerBinDir}/quill`, `${home.providerBinDir}/bash`]).exited;
  return home;
}

/** The first folder of a PATH, which a seat's start puts the provider folder at. */
function firstPathEntryOf(env: Readonly<Record<string, string | undefined>>): string | undefined {
  return env.PATH?.split(":")[0];
}

async function bootWith(
  home: DaemonHome,
  profiles: readonly object[],
): Promise<{ readonly daemon: BootedDaemon; readonly recording: Recording }> {
  const recording = createRecording();
  const daemon = await bootDaemon(home, {
    launcher: recordingLauncher(recording, { scriptFor: scriptOf(WAKE_ANSWER), firstPid: FIRST_SIM_PID }),
    harnessProfiles: JSON.stringify(profiles),
  });
  cleanups.add(async () => {
    await daemon.stop();
  });
  return { daemon, recording };
}

describe("shell executables have the same launch freedom as any other program", () => {
  test("a profile can optionally describe a shell under an agent name", async () => {
    const home = await homeWithShellBeside();
    const { daemon, recording } = await bootWith(home, [{ provider: "bash-agent", executable: "bash" }]);
    const started = unwrap(
      await daemon.host.start({ seat: "profiled", provider: "bash-agent", workDir: home.rootDir }),
    );
    expect(started.isWakeSent).toBe(false);
    expect<string>(lastSpecOf(recording, "profiled").executable).toBe(`${home.providerBinDir}/bash`);
    expect(recording.typedInto("profiled")).toEqual([]);
  });

  test("a shell launches by name or absolute path without a profile", async () => {
    const home = await homeWithShellBeside();
    const { daemon, recording } = await bootWith(home, [QUILL]);

    unwrap(await daemon.host.spawn({ seat: "by-name", provider: "bash" }));
    unwrap(await daemon.host.spawn({ seat: "by-path", provider: `${home.providerBinDir}/bash` }));
    unwrap(await daemon.host.declare({ seat: "declared", provider: "bash", workDir: home.rootDir }));
    unwrap(await daemon.host.start({ seat: "declared" }));
    for (const seat of ["by-name", "by-path", "declared"]) {
      expect<string>(lastSpecOf(recording, seat).executable).toBe(`${home.providerBinDir}/bash`);
    }
  });
});

describe("profiles may describe executables reached through symbolic links", () => {
  test("a link to a shell remains an executable selected by the authorized caller", async () => {
    const home = await makeHome();
    cleanups.add(home.remove);
    // A shell installed outside the provider folder, reached from it by a link in another case, and by
    // a link to a link under an agent's name. Nothing here is ever run: the PTY is the sim.
    const shells = `${home.dir}/shells`;
    await Bun.spawn(["mkdir", "-p", shells]).exited;
    await Bun.write(`${shells}/bash`, "");
    await Bun.write(`${shells}/dash`, "");
    await Bun.spawn(["chmod", "755", `${shells}/bash`, `${shells}/dash`]).exited;
    await Bun.spawn(["ln", "-s", `${shells}/bash`, `${home.providerBinDir}/Bash`]).exited;
    await Bun.spawn(["ln", "-s", `${shells}/dash`, `${shells}/sh`]).exited;
    await Bun.spawn(["ln", "-s", `${shells}/sh`, `${home.providerBinDir}/quill`]).exited;
    const { daemon, recording } = await bootWith(home, [
      { provider: "bash-agent", executable: "Bash" },
      { provider: "quill", executable: "quill" },
    ]);

    unwrap(await daemon.host.spawn({ seat: "spawned", provider: "Bash" }));
    unwrap(await daemon.host.declare({ seat: "declared", provider: "quill", workDir: home.rootDir }));
    const started = unwrap(await daemon.host.start({ seat: "declared" }));
    expect(started.isWakeSent).toBe(false);
    expect(recording.specs).toHaveLength(2);
  });
});

describe("a configured profile's endpoint reaches its harness", () => {
  test("a profile whose endpoint variable a seat's start would strip stops the daemon before it serves", async () => {
    const home = await homeWithShellBeside();

    await expect(
      createTestRoot({
        rootDir: home.rootDir,
        providerBinDir: home.providerBinDir,
        harnessProfiles: JSON.stringify([{ ...QUILL, endpointEnv: "PATH" }]),
      }),
    ).rejects.toThrow(
      "SEATD_HARNESS_PROFILES profile 1 (quill): endpointEnv 'PATH' is a variable a seat's start strips or sets itself, so it would never carry the endpoint",
    );
  });

  test("a declared seat starts with its endpoint in the profile's variable, and the daemon's PATH beside it", async () => {
    const home = await homeWithShellBeside();
    const { daemon, recording } = await bootWith(home, [QUILL]);

    unwrap(
      await daemon.host.declare({
        seat: "quill-a",
        provider: "quill",
        workDir: home.rootDir,
        endpoint: LOOPBACK_ENDPOINT,
      }),
    );
    unwrap(await daemon.host.start({ seat: "quill-a" }));

    const spec = lastSpecOf(recording, "quill-a");
    expect<string>(spec.executable).toBe(`${home.providerBinDir}/quill`);
    expect(spec.env.QUILL_BASE_URL).toBe(LOOPBACK_ENDPOINT);
    expect(firstPathEntryOf(spec.env)).toBe(home.providerBinDir);
  });
});

/** The configured harness's own wake, typed into a seat as it starts. */
const QUILL_WAKE = "quill wake: reply ok";
interface QuillProfile {
  readonly provider: string;
  readonly executable: string;
  readonly sessions: {
    readonly pin: readonly string[];
    readonly idFlags: readonly string[];
    readonly resume: readonly string[];
  };
  readonly wakeText: string;
  readonly transcripts: {
    readonly format: string;
    readonly recordsDir: string;
    readonly projectsDir: string;
  };
}

/** A harness with exact session flags and its sessions filed by process, as Claude Code files its own. */
const QUILL_AGENT: QuillProfile = {
  provider: "quill",
  executable: "quill",
  sessions: {
    pin: ["--session", "{session}"],
    idFlags: ["--session", "--resume"],
    resume: ["--resume", "{session}"],
  },
  wakeText: QUILL_WAKE,
  transcripts: { format: "processRecords", recordsDir: ".quill/sessions", projectsDir: ".quill/projects" },
};
/** The wake's answer with the screen cleared after it, the echo of the stamped text, the clear after Enter. */
const DELIVERY_SCRIPT: readonly string[] = [`ok\r\n${CLEAR_SCREEN}`, "host: hello quill", CLEAR_SCREEN];
const TERMINAL_STATES: readonly string[] = ["confirmed", "unverifiable", "failed"];

function userTurn(text: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
}

interface QuillWorld {
  readonly home: DaemonHome;
  readonly workDir: string;
  readonly transcriptHome: string;
  readonly daemon: BootedDaemon;
  readonly recording: Recording;
}

/** A daemon with the Quill profile above, a work folder, and the home folder its transcripts go under. */
async function bootQuillWorld(): Promise<QuillWorld> {
  const home = await makeHome();
  cleanups.add(home.remove);
  await Bun.write(`${home.providerBinDir}/quill`, "");
  await Bun.spawn(["chmod", "755", `${home.providerBinDir}/quill`]).exited;
  const workDir = `${home.dir}/work`;
  const transcriptHome = `${home.dir}/harness-home`;
  await Bun.spawn(["mkdir", "-p", workDir, transcriptHome]).exited;
  const recording = createRecording();
  const daemon = await bootDaemon(home, {
    launcher: recordingLauncher(recording, {
      scriptFor: scriptOf(DELIVERY_SCRIPT),
      firstPid: FIRST_SIM_PID,
    }),
    harnessProfiles: JSON.stringify([QUILL_AGENT]),
    transcriptHomeDir: absolute(transcriptHome),
  });
  cleanups.add(async () => {
    await daemon.stop();
  });
  return { home, workDir, transcriptHome, daemon, recording };
}

describe("an agent CLI seatd ships no profile for runs through the profile configuration gives it", () => {
  test(
    "a seat is started with its pinned session, a message to it is confirmed in that session's transcript, and it resumes into the session",
    async () => {
      const { home, workDir, transcriptHome, daemon, recording } = await bootQuillWorld();

      unwrap(
        await daemon.host.declare({ seat: "quill-a", provider: "quill", workDir, extraArgs: ["--flag-one"] }),
      );
      const started = unwrap(await daemon.host.start({ seat: "quill-a" }));
      expect(started.isWakeSent).toBe(true);

      // The start runs the configured executable in the workDir, pinned to a new session after the
      // declared args, and types the profile's own wake.
      const spec = lastSpecOf(recording, "quill-a");
      const pinned = spec.args.at(-1) ?? "";
      expect<string>(spec.executable).toBe(`${home.providerBinDir}/quill`);
      expect<string>(spec.cwd).toBe(workDir);
      expect(spec.args).toEqual(["--flag-one", "--session", pinned]);
      expect(pinned).toMatch(UUID_SHAPE);
      expect(recording.typedInto("quill-a")).toEqual([`${QUILL_WAKE}\r`]);

      // The harness files the pinned session where the profile says, slugged from the folder it runs in.
      const transcript = `${transcriptHome}/.quill/projects/${claudeProjectSlug(workDir)}/${pinned}.jsonl`;
      const earlier = userTurn("an earlier note");
      await Bun.write(transcript, earlier);

      const queued = unwrap(await daemon.host.sendMessage({ seat: "quill-a", text: "hello quill" }));
      const actuated = await awaitDelivery(daemon, queued.messageId, {
        states: ["actuated", ...TERMINAL_STATES],
      });
      expect(actuated.state).toBe("actuated");
      expect(recording.typedInto("quill-a").join("")).toContain("host: hello quill");

      await Bun.write(transcript, earlier + userTurn("host: hello quill"));
      const confirmed = await awaitDelivery(daemon, queued.messageId, { states: TERMINAL_STATES });
      expect(confirmed.state).toBe("confirmed");
      expect(confirmed.baselineBytes).toBe(new TextEncoder().encode(earlier).length);

      unwrap(await drive(daemon.root, daemon.host.stop("quill-a")));
      await awaitSeatGone(daemon, "quill-a", { what: "quill-a stopped" });

      // A resume keeps the declared args and continues the pinned session by the profile's resume flags.
      const resumed = unwrap(await drive(daemon.root, daemon.host.resume("quill-a")));
      expect(resumed.pid).not.toBe(started.pid);
      expect(resumed.warnings).toEqual([]);
      expect(lastSpecOf(recording, "quill-a").args).toEqual(["--flag-one", "--resume", pinned]);
      expect(recording.typedInto("quill-a").filter((typed) => typed === `${QUILL_WAKE}\r`)).toHaveLength(2);
    },
    PINNED_SESSION_TIMEOUT_MS,
  );
});
