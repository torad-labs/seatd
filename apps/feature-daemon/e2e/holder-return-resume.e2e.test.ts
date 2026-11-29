import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import type { MemoryTerminal } from "#features/seats/terminal-holder.memory.ts";
import { createMemoryLogger, type MemoryLogger, type MemoryLogLine } from "#kernel/logger.memory.ts";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import {
  awaitStamp,
  memoryHolder,
  memoryHolderRig,
  onlyOpenEpisode,
  recoveryCancellation,
  terminalOf,
} from "./_memory-holder-rig.ts";

/*
 * The resume after a terminal holder's graceful stop (15-fleet-commands.md section 2.5), under a running
 * daemon whose seats run in a memory holder, through the real socket, the real screen engine and the real
 * database. A holder that stops says so first, and its seats end stamped for a stop; once a new holder
 * answers, each resumes in its own session. A holder that crashed said nothing, and nothing resumes.
 */

// A test boots a daemon over a holder and waits on its reconnects, which took over Bun's default 5 s under load.
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();
const { freshHome, bootOver } = memoryHolderRig(cleanups);

afterEach(cleanups.runAll);

const SEAT = "builder-a";
const RESUMED = "resumed the seats the graceful stop ended";
const LEFT_OFF = "SEATD_RESUME_AFTER_DRAIN is off; the seats with a conversation stay stopped";
/** How many clock slices a test waits, after the new holder answered, to see that nothing was started. */
const QUIET_SLICES = 50;
const SLICE_MS = 20;

/** The arguments a terminal's process was started with, after its executable. */
function argsOf(terminal: MemoryTerminal): readonly string[] {
  return terminal.spawn.argv.slice(1);
}

/** A daemon over a memory holder with the claude seat declared and started, and the session its start pinned. */
async function startedSeat(options: { readonly resumeAfterDrain?: "on" | "off" } = {}): Promise<{
  readonly daemon: BootedDaemon;
  readonly holder: ReturnType<typeof memoryHolder>;
  readonly logger: MemoryLogger;
  readonly pinned: string;
  readonly home: Awaited<ReturnType<typeof freshHome>>;
}> {
  const home = await freshHome();
  const holder = memoryHolder();
  const logger = createMemoryLogger();
  const daemon = await bootOver(home, holder, { logger, ...options });
  unwrap(await daemon.host.declare({ seat: SEAT, provider: "claude", workDir: home.rootDir }));
  const started = unwrap(await daemon.host.start({ seat: SEAT }));
  const args = argsOf(terminalOf(holder, started.pid));
  const at = args.indexOf("--session-id");
  const pinned = args[at + 1];
  if (at < 0 || pinned === undefined) {
    throw new Error(`the start pinned no session: ${args.join(" ")}`);
  }
  return { daemon, holder, logger, pinned, home };
}

function linesSaying(logger: MemoryLogger, message: string): readonly MemoryLogLine[] {
  return logger.lines().filter((line) => line.message === message);
}

/** The terminals the seat runs on now, in the holder's current life. */
function openTerminalsOf(holder: ReturnType<typeof memoryHolder>): readonly MemoryTerminal[] {
  return holder.terminals.filter((terminal) => terminal.isOpen);
}

async function waitQuietly(daemon: BootedDaemon): Promise<void> {
  for (let slice = 0; slice < QUIET_SLICES; slice += 1) {
    daemon.root.clock.advance(SLICE_MS);
    await Bun.sleep(1);
  }
}

describe("a terminal holder stopped and started again under a running daemon", () => {
  test("each seat its stop ended resumes in its own session without typing a wake", async () => {
    const { daemon, holder, logger, pinned } = await startedSeat({ resumeAfterDrain: "on" });

    holder.stop();
    holder.start();

    const resumed = await awaitValue(daemon, () => openTerminalsOf(holder)[0], {
      what: "the seat resumed on the new holder",
    });
    const line = await awaitValue(daemon, () => linesSaying(logger, RESUMED)[0], {
      what: "the resume's log line",
    });
    expect(argsOf(resumed)).toEqual(["--effort", "high", "--resume", pinned, "--name", SEAT]);
    expect(unwrap(await daemon.host.alive(SEAT)).isAlive).toBe(true);
    expect(line.fields).toEqual({ resumed: [SEAT], skipped: [], failed: [] });
    expect(resumed.written).toEqual([]);
  });

  test("with the resume off, the seat stays stopped and the log names it", async () => {
    const { daemon, holder, logger } = await startedSeat({ resumeAfterDrain: "off" });

    holder.stop();
    holder.start();

    const line = await awaitValue(daemon, () => linesSaying(logger, LEFT_OFF)[0], { what: "the log line" });
    await waitQuietly(daemon);
    expect(line.fields).toEqual({ seats: [SEAT] });
    expect(openTerminalsOf(holder)).toEqual([]);
    expect(unwrap(await daemon.host.alive(SEAT)).isAlive).toBe(false);
  });

  test("a seat left stopped with the resume off is not brought back by the next daemon with the resume on", async () => {
    const { daemon, holder, logger, home } = await startedSeat({ resumeAfterDrain: "off" });

    holder.stop();
    holder.start();
    await awaitValue(daemon, () => linesSaying(logger, LEFT_OFF)[0], { what: "the log line" });
    await waitQuietly(daemon);
    expect(await daemon.stop()).toBe(0);
    expect(await recoveryCancellation(home, SEAT)).toBeGreaterThan(0);

    // The holder's stop was inside the first daemon's run, which is where the next daemon reads its seats from: it
    // lists that same stop again. The seat's restoration was cancelled, so the daemon resumes nothing from it.
    const next = await bootOver(home, holder, { logger, resumeAfterDrain: "on" });
    await waitQuietly(next);
    expect(openTerminalsOf(holder)).toEqual([]);
    expect(unwrap(await next.host.alive(SEAT)).isAlive).toBe(false);
    expect(linesSaying(logger, RESUMED)).toEqual([]);
  });
});

describe("a terminal holder that crashed and came back", () => {
  test("ends the seat with the holder and resumes nothing", async () => {
    const { daemon, holder, logger, home } = await startedSeat();
    const episode = await onlyOpenEpisode(home);

    holder.crash();
    holder.start();

    expect(await awaitStamp(daemon, { home, id: episode.id })).toMatchObject({ reason: "faultTruncated" });
    // The seat stays stopped once the new holder has answered: a spawn on it shows the holder is back.
    const next = unwrap(await daemon.host.spawn({ seat: "probe", provider: "claude" }));
    await waitQuietly(daemon);
    expect(openTerminalsOf(holder).map((terminal) => terminal.pid)).toEqual([next.pid]);
    expect(unwrap(await daemon.host.alive(SEAT)).isAlive).toBe(false);
    expect(linesSaying(logger, RESUMED)).toEqual([]);
  });
});
