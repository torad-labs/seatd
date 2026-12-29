import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createMemoryLogger, type MemoryLogger, type MemoryLogLine } from "@seatd/host/logger.memory";
import { createUserManagerMemory, type UserManagerMemory } from "#features/daemon/user-manager.memory.ts";
import type { MemoryTerminal } from "#features/seats/terminal-holder.memory.ts";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, drive, unwrap } from "./_harness.ts";
import {
  awaitStamp,
  memoryHolder,
  memoryHolderRig,
  onlyOpenEpisode,
  pauseHolderSpawns,
  pendingRecovery,
  stampOf,
  terminalOf,
} from "./_memory-holder-rig.ts";

/*
 * The resume after a stop of the whole user manager, at a reboot, a shutdown or a logout, with the seats in a
 * memory terminal holder (15-fleet-commands.md section 2.5), over daemons booted one after another on the same
 * home and real database file, through the real socket and the real screen engine. The manager stops the
 * holder and every seat's scope beside the daemon, so the daemon ends its seats itself and records the stop,
 * and the next daemon resumes every seat that stop ended. A holder that crashed still resumes nothing.
 */

// A test boots two daemons over one holder and drives each one's stop, which took over Bun's default 5 s under load.
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();
const { freshHome, bootOver } = memoryHolderRig(cleanups);

afterEach(cleanups.runAll);

const SEAT = "builder-a";
const RESUMED = "resumed the seats the graceful stop ended";
const STOP_RECORDED =
  "the user manager is stopping as a whole; the seats end with this stop and resume at the next start";
/** How many clock slices a test waits, after the next daemon serves, to see that nothing was started. */
const QUIET_SLICES = 50;
const SLICE_MS = 20;

type Holder = ReturnType<typeof memoryHolder>;

/** The arguments a terminal's process was started with, after its executable. */
function argsOf(terminal: MemoryTerminal): readonly string[] {
  return terminal.spawn.argv.slice(1);
}

function linesSaying(logger: MemoryLogger, message: string): readonly MemoryLogLine[] {
  return logger.lines().filter((line) => line.message === message);
}

/** The terminals open in the holder's current life. */
function openTerminalsOf(holder: Holder): readonly MemoryTerminal[] {
  return holder.terminals.filter((terminal) => terminal.isOpen);
}

async function waitQuietly(daemon: BootedDaemon): Promise<void> {
  for (let slice = 0; slice < QUIET_SLICES; slice += 1) {
    daemon.root.clock.advance(SLICE_MS);
    await Bun.sleep(1);
  }
}

/** A daemon over a memory holder and user manager, with the claude seat declared and started, and the session its start pinned. */
async function startedSeat(): Promise<{
  readonly daemon: BootedDaemon;
  readonly holder: Holder;
  readonly userManager: UserManagerMemory;
  readonly logger: MemoryLogger;
  readonly pinned: string;
  readonly pid: number;
  readonly home: Awaited<ReturnType<typeof freshHome>>;
}> {
  const home = await freshHome();
  const holder = memoryHolder();
  const userManager = createUserManagerMemory();
  const logger = createMemoryLogger();
  const daemon = await bootOver(home, holder, { logger, userManager });
  unwrap(await daemon.host.declare({ seat: SEAT, provider: "claude", workDir: home.rootDir }));
  const { pid } = unwrap(await daemon.host.start({ seat: SEAT }));
  const args = argsOf(terminalOf(holder, pid));
  const at = args.indexOf("--session-id");
  const pinned = args[at + 1];
  if (at < 0 || pinned === undefined) {
    throw new Error(`the start pinned no session: ${args.join(" ")}`);
  }
  return { daemon, holder, userManager, logger, pinned, pid, home };
}

/**
 * The machine comes back: the holder's next life answers, and a daemon boots over the same home and holder, on a
 * host that set `SEATD_RESUME_AFTER_DRAIN=on`, since these are the specs of a conversation's resume.
 */
async function nextBoot(
  started: Awaited<ReturnType<typeof startedSeat>>,
  options: { readonly bootId?: string } = {},
): Promise<{ readonly daemon: BootedDaemon; readonly logger: MemoryLogger }> {
  started.holder.start();
  const logger = createMemoryLogger();
  const daemon = await bootOver(started.home, started.holder, {
    logger,
    userManager: createUserManagerMemory(),
    resumeAfterDrain: "on",
    ...options,
  });
  return { daemon, logger };
}

describe("a plain terminal after reboot", () => {
  test("a plain terminal restarts from its saved command after the user manager stops", async () => {
    const home = await freshHome();
    await Bun.write(`${home.providerBinDir}/htop`, "#!/bin/sh\nexit 0\n");
    await Bun.spawn(["chmod", "755", `${home.providerBinDir}/htop`]).exited;
    const holder = memoryHolder();
    const userManager = createUserManagerMemory();
    const daemon = await bootOver(home, holder, { userManager });
    const seat = "process-monitor";
    unwrap(
      await daemon.host.start({
        seat,
        provider: "htop",
        workDir: home.rootDir,
        extraArgs: ["--delay", "10"],
      }),
    );
    const [original] = openTerminalsOf(holder);
    if (original === undefined) {
      throw new Error("the original plain terminal was not started");
    }

    userManager.beginStop();
    expect(await daemon.stop()).toBe(0);
    holder.stop();
    holder.start();
    const next = await bootOver(home, holder, { userManager: createUserManagerMemory() });
    const restarted = await awaitValue(next, () => openTerminalsOf(holder)[0], {
      what: "the generic terminal restored after reboot",
    });
    expect(restarted.spawn.argv).toEqual(original.spawn.argv);
    expect(restarted.spawn.cwd).toBe(original.spawn.cwd);
    expect(unwrap(await next.host.alive(seat)).isAlive).toBe(true);
  });
});

describe("a changed kernel boot", () => {
  test("a new boot restores a seat whose shutdown SIGHUP arrived before the daemon's stop marker", async () => {
    const started = await startedSeat();
    const episode = await onlyOpenEpisode(started.home);
    terminalOf(started.holder, started.pid).end({ code: undefined, signal: "SIGHUP" });
    await awaitStamp(started.daemon, { home: started.home, id: episode.id });
    started.daemon.root.clock.advance(SLICE_MS);
    started.userManager.beginStop();
    expect(await started.daemon.stop()).toBe(0);
    started.holder.stop();
    const next = await nextBoot(started, { bootId: "after-shutdown-signal" });
    const resumed = await awaitValue(next.daemon, () => openTerminalsOf(started.holder)[0], {
      what: "the seat signaled before the shutdown marker",
    });
    expect(argsOf(resumed)).toEqual(["--effort", "high", "--resume", started.pinned, "--name", SEAT]);
  });

  test("a new boot restores holder seats when a timed out manager query recorded no shutdown marker", async () => {
    const started = await startedSeat();
    // A timed out systemctl query answers false, as this memory manager does until beginStop.
    expect(await started.daemon.stop()).toBe(0);
    started.holder.stop();
    const next = await nextBoot(started, { bootId: "after-unobserved-shutdown" });
    const resumed = await awaitValue(next.daemon, () => openTerminalsOf(started.holder)[0], {
      what: "the seat restored without a shutdown marker",
    });
    expect(argsOf(resumed)).toEqual(["--effort", "high", "--resume", started.pinned, "--name", SEAT]);
  });

  test("a new boot leaves explicitly stopped and naturally completed declarations stopped", async () => {
    const started = await startedSeat();
    unwrap(await drive(started.daemon.root, started.daemon.host.stop(SEAT)));
    const finished = "completed-script";
    const launched = unwrap(
      await started.daemon.host.start({ seat: finished, provider: "/bin/sh", workDir: started.home.rootDir }),
    );
    terminalOf(started.holder, launched.pid).end({ code: 0, signal: undefined });
    await waitQuietly(started.daemon);
    expect(await started.daemon.stop()).toBe(0);
    started.holder.stop();
    const next = await nextBoot(started, { bootId: "after-deliberate-ends" });
    await waitQuietly(next.daemon);
    expect(openTerminalsOf(started.holder)).toEqual([]);
    expect(linesSaying(next.logger, RESUMED)).toEqual([]);
  });
});

describe("a stop of the whole user manager, with the terminal holder on", () => {
  test("ends the seat for the stop, and the next daemon resumes it in its own session", async () => {
    const started = await startedSeat();
    const episode = await onlyOpenEpisode(started.home);

    started.userManager.beginStop();
    expect(await started.daemon.stop()).toBe(0);
    expect(await stampOf(started.home, episode.id)).toMatchObject({ reason: "daemonShutdown" });
    expect(linesSaying(started.logger, STOP_RECORDED)).toHaveLength(1);
    // The manager stops the holder beside the daemon; the machine comes back with a new one.
    started.holder.stop();
    const next = await nextBoot(started);

    const resumed = await awaitValue(next.daemon, () => openTerminalsOf(started.holder)[0], {
      what: "the seat resumed on the new holder",
    });
    expect(argsOf(resumed)).toEqual(["--effort", "high", "--resume", started.pinned, "--name", SEAT]);
    const line = await awaitValue(next.daemon, () => linesSaying(next.logger, RESUMED)[0], {
      what: "the resume's log line",
    });
    expect(line.fields).toEqual({ resumed: [SEAT], skipped: [], failed: [] });
  });

  test("a seat its scope's stop ended while the daemon waited on the manager's answer resumes too", async () => {
    const started = await startedSeat();
    const episode = await onlyOpenEpisode(started.home);
    started.userManager.beginStop();
    started.userManager.hold();

    started.daemon.root.signals.raise("SIGTERM");
    await awaitValue(started.daemon, () => started.userManager.held > 0 || undefined, {
      what: "the daemon asking the user manager",
    });
    // systemd stops the seat's scope with SIGHUP at the same moment it stops the daemon.
    terminalOf(started.holder, started.pid).end({ code: undefined, signal: "SIGHUP" });
    expect(await awaitStamp(started.daemon, { home: started.home, id: episode.id })).toMatchObject({
      reason: "signaled",
    });
    started.userManager.release();
    expect(await drive(started.daemon.root, started.daemon.exited)).toBe(0);
    await started.daemon.stop();
    started.holder.stop();
    const next = await nextBoot(started);

    const resumed = await awaitValue(next.daemon, () => openTerminalsOf(started.holder)[0], {
      what: "the seat resumed on the new holder",
    });
    expect(argsOf(resumed)).toEqual(["--effort", "high", "--resume", started.pinned, "--name", SEAT]);
  });
});

describe("a holder that crashed between two daemons that stopped on their own", () => {
  test("ends the seat with the holder, and the next daemon resumes nothing", async () => {
    const started = await startedSeat();
    const episode = await onlyOpenEpisode(started.home);

    expect(await started.daemon.stop()).toBe(0);
    expect(linesSaying(started.logger, STOP_RECORDED)).toEqual([]);
    started.holder.crash();
    const next = await nextBoot(started);

    expect(await awaitStamp(next.daemon, { home: started.home, id: episode.id })).toMatchObject({
      reason: "faultTruncated",
    });
    await waitQuietly(next.daemon);
    expect(openTerminalsOf(started.holder)).toEqual([]);
    expect(unwrap(await next.daemon.host.alive(SEAT)).isAlive).toBe(false);
    expect(linesSaying(next.logger, RESUMED)).toEqual([]);
  });
});

describe("cancelling restoration while a launch is in flight", () => {
  test("stop and undeclare both cancel a launch already admitted on the next boot", async () => {
    for (const verb of ["stop", "undeclare"] as const) {
      const started = await startedSeat();
      started.userManager.beginStop();
      await started.daemon.stop();
      started.holder.stop();
      started.holder.start();
      const paused = pauseHolderSpawns(started.holder);
      const daemon = await bootOver(started.home, started.holder, {
        bootId: "delayed-launch-boot",
        resumeAfterDrain: "on",
      });
      await awaitValue(daemon, () => paused.isSpawning() || undefined, {
        what: `${verb}: restoration admission in flight`,
      });
      const cancelled = daemon.host[verb](SEAT).then((result): void => {
        expect(result.ok, verb).toBe(true);
      });
      await awaitValue(daemon, async () => (await pendingRecovery(started.home)).length === 0 || undefined, {
        what: `${verb}: durable cancellation`,
      });
      paused.release();
      await drive(daemon.root, cancelled);
      await waitQuietly(daemon);
      expect(openTerminalsOf(started.holder), verb).toEqual([]);
      expect(await pendingRecovery(started.home), verb).toEqual([]);
    }
  });
});
