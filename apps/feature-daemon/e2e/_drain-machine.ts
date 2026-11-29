import { createMemoryLogger, type MemoryLogger, type MemoryLogLine } from "#kernel/logger.memory.ts";
import { awaitValue } from "./_awaits.ts";
import type { Cleanups } from "./_cleanups.ts";
import { absolute } from "./_fleet.ts";
import {
  type BootedDaemon,
  type BootOptions,
  bootDaemon,
  createRecording,
  type DaemonHome,
  makeHome,
  type Recording,
  recordingLauncher,
  scriptOf,
  unwrap,
} from "./_harness.ts";

/**
 * One machine for the specs of the resume after a graceful drain (15-fleet-commands.md section 2.5): a daemon
 * stopped and booted again on the same home and real database file, through the real socket and the same
 * composition root the daemon runs. The seats run in this process, as with no terminal holder, so a graceful stop
 * ends every seat. Only the PTY is a fake, and the log is read from a memory logger in place of standard error.
 */

const FIRST_SIM_PID = 940_000;
/** How long a test waits, on the manual clock, to see that nothing was started. */
const QUIET_SLICES = 50;
const SLICE_MS = 20;

/** What a test may ask of one boot: the resume setting, the clock's start and the harness profiles a host adds. */
type MachineBoot = Pick<BootOptions, "resumeAfterDrain" | "clockStartMs" | "harnessProfiles">;

export const RESUMED = "resumed the seats the graceful stop ended";
export const LEFT_OFF = "SEATD_RESUME_AFTER_DRAIN is off; the seats with a conversation stay stopped";

/** One home's daemons: the same recording, log and database file for each boot over it. */
export interface Machine {
  readonly home: DaemonHome;
  readonly workDir: string;
  readonly recording: Recording;
  readonly logger: MemoryLogger;
  /**
   * A daemon over the home, stopped after the test unless the test stopped it. It resumes conversations, as a
   * host that set `SEATD_RESUME_AFTER_DRAIN=on` does, unless the test asks for the product's default, `off`.
   */
  boot(options?: MachineBoot): Promise<BootedDaemon>;
}

export async function newDrainMachine(cleanups: Cleanups): Promise<Machine> {
  const home = await makeHome();
  cleanups.add(home.remove);
  const workDir = `${home.dir}/work`;
  const transcriptHomeDir = absolute(`${home.dir}/harness-home`);
  await Bun.spawn(["mkdir", "-p", workDir, transcriptHomeDir]).exited;
  await Bun.write(`${home.providerBinDir}/codex`, "");
  await Bun.spawn(["chmod", "755", `${home.providerBinDir}/codex`]).exited;
  const recording = createRecording();
  const logger = createMemoryLogger();
  const boot = async (options: MachineBoot = {}): Promise<BootedDaemon> => {
    const daemon = await bootDaemon(home, {
      launcher: recordingLauncher(recording, { scriptFor: scriptOf(["ok\r\n"]), firstPid: FIRST_SIM_PID }),
      storage: "sqlite-file",
      logger,
      transcriptHomeDir,
      resumeAfterDrain: "on",
      ...options,
    });
    cleanups.add(async () => {
      await daemon.stop().catch(() => undefined);
    });
    return daemon;
  };
  return { home, workDir, recording, logger, boot };
}

/** Declares a claude seat in the machine's working folder. */
export async function declareClaude(
  machine: Machine,
  daemon: BootedDaemon,
  declared: { readonly seat: string; readonly extraArgs?: readonly string[] },
): Promise<void> {
  const { seat, extraArgs = [] } = declared;
  const { workDir } = machine;
  unwrap(await daemon.host.declare({ seat, provider: "claude", workDir, extraArgs: [...extraArgs] }));
}

export function specsOf(recording: Recording, seat: string): number {
  return recording.specs.filter((spec) => spec.env.TORAD_SEAT === seat).length;
}

export function linesSaying(logger: MemoryLogger, message: string): readonly MemoryLogLine[] {
  return logger.lines().filter((line) => line.message === message);
}

/** The one log line with `message`, once the daemon has written it. */
export function awaitLine(
  daemon: BootedDaemon,
  said: { readonly logger: MemoryLogger; readonly message: string },
): Promise<MemoryLogLine> {
  return awaitValue(daemon, () => linesSaying(said.logger, said.message)[0], {
    what: `the log line '${said.message}'`,
  });
}

/** Moves the manual clock on a while, yielding to real I/O, so a start that was going to happen would. */
export async function waitQuietly(daemon: BootedDaemon): Promise<void> {
  for (let slice = 0; slice < QUIET_SLICES; slice += 1) {
    daemon.root.clock.advance(SLICE_MS);
    await Bun.sleep(1);
  }
}
