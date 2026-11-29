import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { claudeRecordedStartOf } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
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
  refusalOf,
  scriptOf,
  unwrap,
} from "./_harness.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const SEAT = "the-lead";

/** What a resume of the seat into `session` launches: the declared effort, the resume, and the seat's name. */
function resumedInto(session: string): readonly string[] {
  return ["--effort", "high", "--resume", session, "--name", SEAT];
}
const STORED_SESSION = "stored-session";
const REQUESTED_SESSION = "requested-session";
const STALE_PID_OFFSET = 1_000_000;

interface RegistryDaemon {
  readonly daemon: BootedDaemon;
  readonly home: DaemonHome;
  readonly recording: Recording;
}

function absolute(path: string): AbsolutePath {
  const parsed = parseAbsolutePath(path);
  if (!parsed.ok) {
    throw new Error(`test path is not absolute: ${path}`);
  }
  return parsed.value;
}

/** Starts a real process so the registry's liveness check is exercised. */
function startLiveHolder(): Bun.Subprocess<"ignore", "ignore", "ignore"> {
  const holder = Bun.spawn({
    cmd: ["/bin/sleep", "600"],
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanups.add(async () => {
    if (holder.exitCode === null) {
      holder.kill("SIGTERM");
    }
    await holder.exited;
  });
  return holder;
}

/** Ends the test process once its pre-resume state has been asserted. */
async function stopLiveHolder(holder: Bun.Subprocess<"ignore", "ignore", "ignore">): Promise<void> {
  if (holder.exitCode === null) {
    holder.kill("SIGTERM");
  }
  await holder.exited;
}

/** `pid`'s start as Claude Code records it on this host, the form the registry validates it in. */
function processStartOf(pid: number): string {
  const start = claudeRecordedStartOf(pid);
  if (start === "") {
    throw new Error(`process ${pid} has no readable recorded start`);
  }
  return start;
}

/** The current registry identity of a test-owned live process. */
function liveIdentityOf(holder: Bun.Subprocess<"ignore", "ignore", "ignore">): {
  readonly pid: number;
  readonly recordPid: number;
  readonly procStart: string;
} {
  return { pid: holder.pid, recordPid: holder.pid, procStart: processStartOf(holder.pid) };
}

/** Writes one actual Claude-style process record under the named configuration root. */
async function writeRecord(options: {
  readonly home: string;
  readonly root: string;
  readonly pid: number;
  readonly sessionId: string;
  readonly recordPid?: number | undefined;
  readonly procStart?: string | undefined;
}): Promise<void> {
  const folder = `${options.home}/${options.root}/sessions`;
  const fields: [string, string | number | undefined][] = [
    ["sessionId", options.sessionId],
    ["pid", options.recordPid],
    ["procStart", options.procStart],
  ];
  await Bun.spawn(["mkdir", "-p", folder]).exited;
  await Bun.write(
    `${folder}/${options.pid}.json`,
    JSON.stringify(Object.fromEntries(fields.filter(([, value]) => value !== undefined))),
  );
}

/** A real daemon socket over a test home, with the PTY boundary recorded for the resume argv. */
async function bootRegistryDaemon(
  options: { readonly harnessProfiles?: string } = {},
): Promise<RegistryDaemon> {
  const home = await makeHome();
  cleanups.add(home.remove);
  const recording = createRecording();
  const daemon = await bootDaemon(home, {
    ...options,
    transcriptHomeDir: absolute(home.dir),
    launcher: recordingLauncher(recording, { scriptFor: scriptOf([]) }),
  });
  cleanups.add(async () => {
    await daemon.stop();
  });
  return { daemon, home, recording };
}

async function declareResumableSeat(
  daemon: BootedDaemon,
  workDir: string,
  sessionId = STORED_SESSION,
): Promise<void> {
  unwrap(
    await daemon.host.declare({
      seat: SEAT,
      provider: "claude",
      workDir,
      harnessSessionId: sessionId,
    }),
  );
}

test("resume finds a holder in every matching .claude* root and refuses before the declaration or either process changes", async () => {
  const { daemon, home, recording } = await bootRegistryDaemon();
  const holder = startLiveHolder();
  await writeRecord({
    home: home.dir,
    root: ".claude",
    pid: holder.pid + STALE_PID_OFFSET,
    sessionId: STORED_SESSION,
  });
  await writeRecord({
    home: home.dir,
    root: ".claude-claudex",
    ...liveIdentityOf(holder),
    sessionId: STORED_SESSION,
  });
  await declareResumableSeat(daemon, home.dir);
  const refused = await daemon.host.resume(SEAT);

  expect(refusalOf(refused)).toEqual({
    error: "SPAWN_FAILED",
    reason: `session ${STORED_SESSION} is already held by live process ${holder.pid}`,
  });
  expect(recording.specs).toEqual([]);
  expect(holder.exitCode).toBeNull();

  await stopLiveHolder(holder);
  unwrap(await daemon.host.resume(SEAT));
  expect(lastSpecOf(recording, SEAT).args).toEqual(resumedInto(STORED_SESSION));
});

test("ignores a stale process record and resumes the stored conversation", async () => {
  const { daemon, home, recording } = await bootRegistryDaemon();
  await writeRecord({
    home: home.dir,
    root: ".claude",
    pid: process.pid + STALE_PID_OFFSET,
    sessionId: STORED_SESSION,
  });
  await declareResumableSeat(daemon, home.dir);
  unwrap(await daemon.host.resume(SEAT));

  expect(lastSpecOf(recording, SEAT).args).toEqual(resumedInto(STORED_SESSION));
});

test("allows a session whose live PID record has stale procfs start ticks", async () => {
  const { daemon, home, recording } = await bootRegistryDaemon();
  const holder = startLiveHolder();
  const identity = liveIdentityOf(holder);
  await writeRecord({
    home: home.dir,
    root: ".claude",
    ...identity,
    procStart: `${identity.procStart}0`,
    sessionId: STORED_SESSION,
  });
  await declareResumableSeat(daemon, home.dir);
  unwrap(await daemon.host.resume(SEAT));

  expect(lastSpecOf(recording, SEAT).args).toEqual(resumedInto(STORED_SESSION));
  expect(holder.exitCode).toBeNull();
});

test("allows a session whose live PID record names another process PID", async () => {
  const { daemon, home, recording } = await bootRegistryDaemon();
  const holder = startLiveHolder();
  const identity = liveIdentityOf(holder);
  await writeRecord({
    home: home.dir,
    root: ".claude",
    ...identity,
    recordPid: identity.pid + STALE_PID_OFFSET,
    sessionId: STORED_SESSION,
  });
  await declareResumableSeat(daemon, home.dir);
  unwrap(await daemon.host.resume(SEAT));

  expect(lastSpecOf(recording, SEAT).args).toEqual(resumedInto(STORED_SESSION));
  expect(holder.exitCode).toBeNull();
});

test("a legacy profile refuses a matching live filename PID without record identities", async () => {
  const { daemon, home, recording } = await bootRegistryDaemon({
    harnessProfiles: JSON.stringify([
      { provider: "claude", sessionRegistry: { pidField: null, procStartField: null } },
    ]),
  });
  const holder = startLiveHolder();
  await writeRecord({ home: home.dir, root: ".claude", pid: holder.pid, sessionId: STORED_SESSION });
  await declareResumableSeat(daemon, home.dir);
  const refused = await daemon.host.resume(SEAT);

  expect(refusalOf(refused)).toEqual({
    error: "SPAWN_FAILED",
    reason: `session ${STORED_SESSION} is already held by live process ${holder.pid}`,
  });
  expect(recording.specs).toEqual([]);
  expect(holder.exitCode).toBeNull();
});

test("does not refuse a requested conversation because a live process holds another one", async () => {
  const { daemon, home, recording } = await bootRegistryDaemon();
  const holder = startLiveHolder();
  await writeRecord({
    home: home.dir,
    root: ".claude",
    ...liveIdentityOf(holder),
    sessionId: "another-session",
  });
  await declareResumableSeat(daemon, home.dir);
  unwrap(await daemon.host.resume(SEAT));

  expect(lastSpecOf(recording, SEAT).args).toEqual(resumedInto(STORED_SESSION));
  expect(holder.exitCode).toBeNull();
});

test("checks the requested session rather than the stored session", async () => {
  const { daemon, home, recording } = await bootRegistryDaemon();
  const holder = startLiveHolder();
  await writeRecord({
    home: home.dir,
    root: ".claude",
    ...liveIdentityOf(holder),
    sessionId: REQUESTED_SESSION,
  });
  await declareResumableSeat(daemon, home.dir);
  const refused = await daemon.host.resume(SEAT, REQUESTED_SESSION);

  expect(refusalOf(refused)).toEqual({
    error: "SPAWN_FAILED",
    reason: `session ${REQUESTED_SESSION} is already held by live process ${holder.pid}`,
  });
  expect(recording.specs).toEqual([]);
  expect(holder.exitCode).toBeNull();
});

test("resume uses a requested session when only the stored session has a live holder", async () => {
  const { daemon, home, recording } = await bootRegistryDaemon();
  const holder = startLiveHolder();
  await writeRecord({
    home: home.dir,
    root: ".claude",
    ...liveIdentityOf(holder),
    sessionId: STORED_SESSION,
  });
  await declareResumableSeat(daemon, home.dir);
  unwrap(await daemon.host.resume(SEAT, REQUESTED_SESSION));

  expect(lastSpecOf(recording, SEAT).args).toEqual(resumedInto(REQUESTED_SESSION));
  expect(holder.exitCode).toBeNull();
});
