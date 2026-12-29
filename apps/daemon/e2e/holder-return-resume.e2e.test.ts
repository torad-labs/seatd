import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { HOLDER_ENDED_CAUSE } from "#features/seats/seat.types.ts";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { LEFT_OFF, linesSaying, RESUMED, waitQuietly } from "./_drain-machine.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import {
  argsOf,
  awaitStamp,
  memoryHolder,
  memoryHolderRig,
  onlyOpenEpisode,
  openTerminalsOf,
  recoveryCancellation,
  startPinnedClaude,
} from "./_memory-holder-rig.ts";

/*
 * The resume after a terminal holder's graceful stop, under a running daemon whose seats run in a memory holder,
 * through the real socket, the real screen engine and the real database. A holder that stops says so first, and its
 * seats end stamped for a stop; once a new holder answers, each resumes in its own session. A holder that crashed
 * said nothing, and nothing resumes.
 */

// A test boots a daemon over a holder and waits on its reconnects, which took over Bun's default 5 s under load.
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();
const { freshHome, bootOver } = memoryHolderRig(cleanups);

afterEach(cleanups.runAll);

const SEAT = "builder-a";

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
  const { pinned } = await startPinnedClaude(daemon, { holder, seat: SEAT, workDir: home.rootDir });
  return { daemon, holder, logger, pinned, home };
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

  test("resume off logs and cancels the stop even if the next daemon enables resume", async () => {
    const { daemon, holder, logger, home } = await startedSeat({ resumeAfterDrain: "off" });

    holder.stop();
    holder.start();

    const line = await awaitValue(daemon, () => linesSaying(logger, LEFT_OFF)[0], { what: "the log line" });
    await waitQuietly(daemon);
    expect(line.fields).toEqual({ seats: [SEAT] });
    expect(openTerminalsOf(holder)).toEqual([]);
    expect(unwrap(await daemon.host.alive(SEAT)).isAlive).toBe(false);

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

    expect(await awaitStamp(daemon, { home, id: episode.id })).toMatchObject({
      reason: "faultTruncated",
      exit: undefined,
      cause: HOLDER_ENDED_CAUSE,
    });
    // The seat stays stopped once the new holder has answered: a spawn on it shows the holder is back.
    const next = unwrap(await daemon.host.spawn({ seat: "probe", provider: "claude" }));
    await waitQuietly(daemon);
    expect(openTerminalsOf(holder).map((terminal) => terminal.pid)).toEqual([next.pid]);
    expect(unwrap(await daemon.host.alive(SEAT)).isAlive).toBe(false);
    expect(linesSaying(logger, RESUMED)).toEqual([]);
  });
});
