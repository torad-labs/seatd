import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { HOLDER_ENDED_CAUSE } from "#features/seats/seat.types.ts";
import { createSeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { awaitAlive, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, unwrap } from "./_harness.ts";
import {
  absolute,
  awaitStamp,
  hashShowing,
  interruptedSeat,
  memoryHolder,
  memoryHolderRig,
  onlyOpenEpisode,
  pendingRecovery,
  rememberRecovery,
  SEAT,
  stampOf,
  terminalOf,
} from "./_memory-holder-rig.ts";

/*
 * A feature release over the terminal holder (20-terminal-holder.md sections 6.2 to 6.4), with two daemons
 * over one home and one memory holder between them, through the real socket, the real screen engine and
 * the real database: the first daemon stops for the release and hands its seats on, and the next takes
 * them over with the same process, token and screen, and no new episode.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const LABEL = "ep-release";
const NO_EVENTS = {
  output: (): void => undefined,
  exited: (): void => undefined,
  stopping: (): void => undefined,
  disconnected: (): void => undefined,
};

// Each test boots two daemons over one holder, which took over Bun's default 5 s at a load near 170.
const TEST_TIMEOUT_MS = 30_000;
const MAX_RECOVERY_RETRY_MS = 30_000;
const PRIOR_BOOT_CLOCK_MS = 1_000_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();
const { freshHome, bootOver } = memoryHolderRig(cleanups);

afterEach(cleanups.runAll);

describe("a fatal daemon error with the terminal holder", () => {
  test("a fatal daemon error leaves held seats open and unstamped for takeover", async () => {
    const home = await freshHome();
    const holder = memoryHolder();
    const first = await bootOver(home, holder);
    const spawned = unwrap(await first.host.spawn({ seat: SEAT, provider: "claude" }));
    const terminal = terminalOf(holder, spawned.pid);
    const episode = await onlyOpenEpisode(home);
    first.root.signals.fail(new Error("uncaught daemon failure"));
    expect(await drive(first.root, first.exited)).toBe(1);
    expect(await stampOf(home, episode.id)).toBeUndefined();
    expect(await first.stop()).toBe(1);
    expect(terminal.isOpen).toBe(true);
    expect(await stampOf(home, episode.id)).toBeUndefined();

    const second = await bootOver(home, holder);
    expect(unwrap(await second.host.list()).seats).toMatchObject([{ seat: SEAT, pid: spawned.pid }]);
    expect((await onlyOpenEpisode(home)).id).toBe(episode.id);
    unwrap(await second.host.write({ seat: SEAT, bytes: "after fatal error" }));
    expect(terminal.written.map((bytes) => decoder.decode(bytes)).join("")).toContain("after fatal error");
  });
});

describe("a forced host reboot", () => {
  test("restores the command whose open episode survived on disk", async () => {
    const home = await freshHome();
    const holder = memoryHolder();
    const first = await bootOver(home, holder, {
      bootId: "before-forced-reboot",
      clockStartMs: PRIOR_BOOT_CLOCK_MS,
    });
    unwrap(
      await first.host.start({
        seat: SEAT,
        provider: "/bin/sh",
        workDir: home.rootDir,
        extraArgs: ["-c", "sleep 999"],
      }),
    );
    const episode = await onlyOpenEpisode(home);
    first.root.signals.fail(new Error("power lost"));
    expect(await drive(first.root, first.exited)).toBe(1);
    await first.stop();
    holder.crash();
    holder.start();

    const logger = createMemoryLogger();
    const second = await bootOver(home, holder, { bootId: "after-forced-reboot", logger });
    await awaitAlive(second, SEAT, { isAlive: true }).catch((cause: unknown): never => {
      throw new Error(`forced reboot restoration did not become live: ${JSON.stringify(logger.lines())}`, {
        cause,
      });
    });
    const restored = unwrap(await second.host.list()).seats;
    expect(restored).toMatchObject([{ seat: SEAT, hasExited: false }]);
    expect(await stampOf(home, episode.id)).toMatchObject({ reason: "faultTruncated" });
    expect(holder.terminals[0]?.spawn.argv.slice(1)).toEqual(["-c", "sleep 999"]);
  });
});

describe("a feature release over the terminal holder", () => {
  test("the next daemon takes the seat over with the same process, token and screen, and no new episode", async () => {
    const home = await freshHome();
    const holder = memoryHolder();
    const first = await bootOver(home, holder);
    const spawned = unwrap(await first.host.spawn({ seat: SEAT, provider: "claude", episodeLabel: LABEL }));
    const terminal = terminalOf(holder, spawned.pid);
    terminal.emit(encoder.encode("written before the release\r\n"));
    const hashBefore = await hashShowing(first, "written before the release");
    const episode = await onlyOpenEpisode(home);

    expect(await first.stop()).toBe(0);
    // The planned stop stamped nothing and closed nothing: the holder keeps the terminal, with a checkpoint.
    expect((await onlyOpenEpisode(home)).id).toBe(episode.id);
    expect(terminal.isOpen).toBe(true);
    expect(terminal.checkpoint).toBeDefined();

    const second = await bootOver(home, holder);
    const rows = unwrap(await second.host.list()).seats;
    expect(
      rows.map((row) => ({ seat: row.seat, pid: row.pid, label: row.episodeLabel, ended: row.hasExited })),
    ).toEqual([{ seat: SEAT, pid: spawned.pid, label: LABEL, ended: false }]);
    const seat = await second.connect(spawned.token);
    expect(unwrap(await seat.whoami()).seat).toBe(SEAT);
    seat.close();
    expect(await hashShowing(second, "written before the release")).toBe(hashBefore);
    // Recovery left the taken-over episode open, and no episode was opened for it.
    expect((await onlyOpenEpisode(home)).id).toBe(episode.id);
    expect(await stampOf(home, episode.id)).toBeUndefined();

    unwrap(await second.host.write({ seat: SEAT, bytes: "typed after" }));
    expect(terminal.written.map((bytes) => decoder.decode(bytes)).join("")).toContain("typed after");
    terminal.emit(encoder.encode("written after the release"));
    await hashShowing(second, "written after the release");
  });
});

describe("what the next daemon finds in the holder", () => {
  test("a terminal whose process exited between the daemons is taken over, then ends through its exit", async () => {
    const home = await freshHome();
    const holder = memoryHolder();
    const first = await bootOver(home, holder);
    const spawned = unwrap(await first.host.spawn({ seat: SEAT, provider: "claude", episodeLabel: LABEL }));
    const episode = await onlyOpenEpisode(home);
    expect(await first.stop()).toBe(0);
    terminalOf(holder, spawned.pid).end({ code: 0, signal: undefined });

    const second = await bootOver(home, holder);
    expect(await awaitStamp(second, { home, id: episode.id })).toMatchObject({
      reason: "natural",
      exit: { code: 0, signal: undefined },
    });
  });

  test("an episode no holder hands back is stamped as ended with the holder, after a graceful run too", async () => {
    const home = await freshHome();
    const holder = memoryHolder();
    const first = await bootOver(home, holder);
    unwrap(await first.host.spawn({ seat: SEAT, provider: "claude" }));
    const episode = await onlyOpenEpisode(home);
    expect(await first.stop()).toBe(0);
    holder.crash();
    holder.start();

    const second = await bootOver(home, holder);
    expect(unwrap(await second.host.list()).seats).toEqual([]);
    expect(await stampOf(home, episode.id)).toMatchObject({
      reason: "faultTruncated",
      cause: HOLDER_ENDED_CAUSE,
    });
  });
});

describe("a terminal this release does not own", () => {
  test("a terminal whose tag this release cannot read is left held and untouched", async () => {
    const home = await freshHome();
    const holder = memoryHolder();
    const other = await holder.connect(NO_EVENTS);
    if (!other.ok) {
      throw new Error(other.error.reason);
    }
    const started = await other.value.spawn({
      argv: ["/usr/bin/claude"],
      cwd: absolute("/"),
      env: {},
      size: { cols: 80, rows: 24 },
      terminalName: "xterm-256color",
      tag: { kind: "seat", version: 2, seat: SEAT },
    });
    other.value.detach();
    if (!started.ok) {
      throw new Error(started.error.reason);
    }

    const daemon = await bootOver(home, holder);
    expect(unwrap(await daemon.host.list()).seats).toEqual([]);
    expect(holder.terminals.map((terminal) => ({ pid: terminal.pid, isOpen: terminal.isOpen }))).toEqual([
      { pid: started.value.pid, isOpen: true },
    ]);
  });
});

const interruptedCommand = (): ReturnType<typeof interruptedSeat> => interruptedSeat({ freshHome, bootOver });

describe("durable pending restoration", () => {
  test("an unknown scope baseline keeps intent and retries after the user bus recovers", async () => {
    const { home, holder } = await interruptedCommand();
    const logger = createMemoryLogger();
    const scopes = createSeatScopesMemory({ isCapping: false });
    scopes.failNextScans(2);
    const daemon = await bootOver(home, holder, { logger, scopes, bootId: "loaded-new-boot" });
    await awaitValue(daemon, () => logger.lines().find((line) => line.level === "warn"), {
      what: "failed admission",
    });
    expect(await pendingRecovery(home)).toEqual([SEAT]);
    await awaitAlive(daemon, SEAT, { isAlive: true });
    expect(await pendingRecovery(home)).toEqual([]);
  });

  test("a failed launch followed by a daemon crash retains intent for the next start in the same boot", async () => {
    const { home, holder } = await interruptedCommand();
    holder.failNextSpawn("loaded holder");
    const logger = createMemoryLogger();
    const daemon = await bootOver(home, holder, { logger, bootId: "restoring-boot" });
    await awaitValue(daemon, () => logger.lines().find((line) => line.level === "warn"), {
      what: "failed restoration",
    });
    expect(await pendingRecovery(home)).toEqual([SEAT]);
    daemon.root.signals.fail(new Error("crash before recovery retry"));
    await drive(daemon.root, daemon.exited);
    await daemon.stop();
    const next = await bootOver(home, holder, { bootId: "restoring-boot" });
    await awaitAlive(next, SEAT, { isAlive: true });
    expect(await pendingRecovery(home)).toEqual([]);
  });
});

describe("cancelling pending restoration", () => {
  test.each(["stop", "undeclare"] as const)(
    "%s cancels pending intent durably before a retry",
    async (verb) => {
      const { home, holder } = await interruptedCommand();
      holder.failNextSpawn("temporarily unavailable");
      const logger = createMemoryLogger();
      const daemon = await bootOver(home, holder, { logger, bootId: "cancel-boot" });
      await awaitValue(daemon, () => logger.lines().find((line) => line.level === "warn"), {
        what: "failed restoration",
      });
      expect(await pendingRecovery(home)).toEqual([SEAT]);
      expect((await daemon.host[verb](SEAT)).ok).toBe(true);
      expect(await pendingRecovery(home)).toEqual([]);
      await daemon.stop();
      const next = await bootOver(home, holder, { bootId: "cancel-boot" });
      next.root.clock.advance(MAX_RECOVERY_RETRY_MS);
      expect(holder.terminals).toEqual([]);
      expect(await pendingRecovery(home)).toEqual([]);
    },
  );
});

describe("pending recovery generation checks", () => {
  test("a stale labeled kill preserves pending intent and the later restored generation", async () => {
    const { home, holder } = await interruptedCommand();
    holder.failNextSpawn("temporarily unavailable");
    const logger = createMemoryLogger();
    const daemon = await bootOver(home, holder, { logger, bootId: "guarded-boot" });
    await awaitValue(daemon, () => logger.lines().find((line) => line.level === "warn"), {
      what: "failed restoration",
    });
    expect(unwrap(await daemon.host.kill(SEAT, "obsolete-episode")).isKilled).toBe(false);
    expect(await pendingRecovery(home)).toEqual([SEAT]);
    await awaitAlive(daemon, SEAT, { isAlive: true });
    expect(await pendingRecovery(home)).toEqual([]);
  });

  test("a completed restored script with unacknowledged intent is not run again after a crash", async () => {
    const { home, holder } = await interruptedCommand();
    const daemon = await bootOver(home, holder, { bootId: "finite-script-boot" });
    await awaitAlive(daemon, SEAT, { isAlive: true });
    const episode = await onlyOpenEpisode(home);
    holder.terminals[0]?.end({ code: 0, signal: undefined });
    await awaitStamp(daemon, { home, id: episode.id });
    await rememberRecovery(home, [SEAT]);
    daemon.root.signals.fail(new Error("crash before acknowledgement"));
    await drive(daemon.root, daemon.exited);
    await daemon.stop();
    const next = await bootOver(home, holder, { bootId: "finite-script-boot" });
    await awaitValue(next, async () => (await pendingRecovery(home)).length === 0 || undefined, {
      what: "completion reconciled",
    });
    expect(holder.terminals.filter((terminal) => terminal.isOpen)).toEqual([]);
  });
});
