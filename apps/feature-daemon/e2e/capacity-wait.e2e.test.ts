import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { CAPACITY_WAIT_VERB } from "@seatd/protocol/verb-capacity-wait";
import {
  bootWithWorkDir,
  type CliRun,
  childEnvironment,
  EXIT_FAILED,
  EXIT_NOT_CONFIRMED,
  SEATD_ENTRY,
  seatd,
  seatdAt,
  seatdDriven,
} from "./_cli.ts";
import { createFleetWorld, type FleetDaemon, SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";
import { drive, scriptOf, unwrap } from "./_harness.ts";
import { standInDaemon } from "./_roster-rig.ts";
import { declareAndStart, SEAT, stopSeat } from "./_seat-done.ts";

/*
 * `seatd wait --capacity` as a program refused at the seat ceiling runs it: the candidate CLI as its own process
 * against a real daemon at a ceiling of one, which answers by its own admission test (docs/architecture.md, "Waiting
 * for a seat slot"). The daemon's clock is a manual one, so a held caller stays held until a seat ends; a test knows
 * a caller is held by a look, a `waitCapacity` with a deadline of 0, which counts the callers held.
 */

const world = createFleetWorld();
afterEach(world.runAll);

const QUIET = scriptOf(["ok\r\n"]);
const WAIT_CAPACITY = ["--json", "wait", "--capacity"] as const;
/** How long a poll that does not move the daemon's clock sleeps between looks, and how many looks it takes. */
const POLL_MS = 20;
const POLL_TURNS = 500;

/** How long a quiesce waits for the verbs in flight before it reports itself forced. */
const QUIESCE_DEADLINE_MS = 5000;
/** The `--timeout` a caller that gets no slot gives, which it counts on its own clock. */
const TIMEOUT_MS = 2000;

/** The line a caller prints when the daemon quiesced for a restart, held or arriving after it. */
const QUIESCED_LINE =
  '{"ok":false,"command":"wait","error":"QUIESCED","reason":"the daemon quiesced for a restart and takes no spawn; ask the next daemon once it serves"}';

/** The line a caller released at a ceiling of one prints once the one seat ended. */
const RELEASED_LINE =
  '{"ok":true,"command":"wait","result":{"capacity":{"state":"available","occupied":0,"survivors":0,"maxSeats":1,"waited":true}}}';

/** A `seatd` run under way: what it prints when it ends, and a way to kill it first. */
interface RunningCli {
  kill(): void;
  readonly run: Promise<CliRun>;
}

/** A `seatd` run as its own process that the test can kill, as a program that waits and is killed would be. */
function startCli(daemon: FleetDaemon, args: readonly string[]): RunningCli {
  const child = Bun.spawn([process.execPath, SEATD_ENTRY, ...args], {
    env: childEnvironment({ env: Object.entries(daemon.root.config.seatEnv) }, daemon.home.rootDir),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const run = Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }));
  return { kill: (): void => child.kill("SIGKILL"), run };
}

/** How many callers the daemon holds for a slot now, by a look that holds no one. */
async function heldNow(daemon: FleetDaemon): Promise<number> {
  const seen = unwrap(
    await daemon.host.call("waitCapacity", { args: { timeoutMs: 0 }, read: CAPACITY_WAIT_VERB.readResult }),
  );
  return seen.waiters;
}

/** Looks, without moving the daemon's clock, until the daemon holds `count` callers for a slot. */
async function untilHeld(daemon: FleetDaemon, count: number, turnsLeft = POLL_TURNS): Promise<void> {
  const held = await heldNow(daemon);
  if (held === count) {
    return;
  }
  if (turnsLeft === 0) {
    throw new Error(`the daemon held ${held} caller(s), never ${count}`);
  }
  await Bun.sleep(POLL_MS);
  await untilHeld(daemon, count, turnsLeft - 1);
}

/** A daemon at a ceiling of one, with its one seat running. */
async function fullDaemon(): Promise<{ readonly daemon: FleetDaemon; readonly workDir: string }> {
  const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: QUIET, maxSeats: 1 });
  await declareAndStart(daemon, { seat: SEAT, workDir });
  return { daemon, workDir };
}

function spawnRequest(seat: string, workDir: string): string {
  return JSON.stringify({ seat, provider: "claude", workDir });
}

describe("a caller at the ceiling", () => {
  test(
    "is refused a spawn by its prefix, blocks, is released when the one seat ends, and the next spawn is admitted",
    async () => {
      const { daemon, workDir } = await fullDaemon();
      const refused = await seatd(daemon, ["--json", "spawn"], { stdin: spawnRequest("job-2", workDir) });
      expect(refused.exitCode).toBe(EXIT_FAILED);
      expect(refused.stdout.trim()).toBe(
        '{"ok":false,"command":"spawn","error":"BACKEND_DENIED","reason":"SEAT_CAPACITY_EXHAUSTED: 1/1 seats occupied (1 live, 0 exited-with-pending-scope)"}',
      );
      const waiting = startCli(daemon, WAIT_CAPACITY);
      await untilHeld(daemon, 1);
      await stopSeat(daemon, SEAT);
      const released = await waiting.run;
      expect({ code: released.exitCode, out: released.stdout.trim() }).toEqual({
        code: 0,
        out: RELEASED_LINE,
      });
      const admitted = await seatd(daemon, ["--json", "spawn"], { stdin: spawnRequest("job-2", workDir) });
      expect(admitted.exitCode).toBe(0);
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "two callers, one held and one started as the seat is stopped, are both told a slot is open",
    async () => {
      // Two processes, so the second's arrival and the seat's end interleave as they happen to: this proves both
      // callers are answered, not which turn the end fell in. That a seat ending in any turn of an arrival is never
      // missed is proven turn by turn in `seats-capacity-wait.test.ts`, "a seat that ends while a caller arrives".
      const { daemon } = await fullDaemon();
      const first = startCli(daemon, WAIT_CAPACITY);
      await untilHeld(daemon, 1);
      const second = startCli(daemon, WAIT_CAPACITY);
      await stopSeat(daemon, SEAT);
      const [firstRun, secondRun] = await Promise.all([first.run, second.run]);
      expect({ code: firstRun.exitCode, out: firstRun.stdout.trim() }).toEqual({
        code: 0,
        out: RELEASED_LINE,
      });
      expect(secondRun.exitCode).toBe(0);
      expect(JSON.parse(secondRun.stdout)).toMatchObject({
        ok: true,
        command: "wait",
        result: { capacity: { state: "available", occupied: 0, survivors: 0, maxSeats: 1 } },
      });
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("a caller at the ceiling that does not get a slot", () => {
  test(
    "whose program is killed is let go: the daemon holds nothing for it, and the seat's end answers no one",
    async () => {
      const { daemon } = await fullDaemon();
      const waiting = startCli(daemon, WAIT_CAPACITY);
      await untilHeld(daemon, 1);
      waiting.kill();
      expect((await waiting.run).stdout).toBe("");
      await untilHeld(daemon, 0);
      await stopSeat(daemon, SEAT);
      expect(await heldNow(daemon)).toBe(0);
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "with --timeout ends 5 when no slot opens in time on its own clock, though the daemon's runs ahead, and says how many seats were occupied",
    async () => {
      const { daemon } = await fullDaemon();
      const startedAt = performance.now();
      // The daemon's clock is driven many times faster than this one, so its rounds end early: only the caller's own
      // clock says when the timeout has passed.
      const timedOut = await seatdDriven(daemon, [...WAIT_CAPACITY, "--timeout", `${TIMEOUT_MS}ms`]);
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(TIMEOUT_MS);
      expect({ code: timedOut.exitCode, out: timedOut.stdout.trim() }).toEqual({
        code: EXIT_NOT_CONFIRMED,
        out: '{"ok":false,"command":"wait","error":"WAIT_TIMEOUT","reason":"no seat slot opened within 2000ms: 1/1 seats occupied","result":{"capacity":{"state":"full","occupied":1,"survivors":0,"maxSeats":1,"waited":true}}}',
      });
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("a caller below the ceiling", () => {
  test("returns at once, not held", async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: QUIET, maxSeats: 2 });
    await declareAndStart(daemon, { seat: SEAT, workDir });
    const run = await seatd(daemon, WAIT_CAPACITY);
    expect({ code: run.exitCode, out: run.stdout.trim() }).toEqual({
      code: 0,
      out: '{"ok":true,"command":"wait","result":{"capacity":{"state":"available","occupied":1,"survivors":0,"maxSeats":2,"waited":false}}}',
    });
  });
});

describe("a daemon that cannot answer", () => {
  test("without the capacity-wait capability is refused UNSUPPORTED, and nothing is sent to it", async () => {
    const standIn = await standInDaemon({ capabilities: [] });
    try {
      const run = await standIn.run([...WAIT_CAPACITY]);
      expect({ code: run.code, out: run.out.trim() }).toEqual({
        code: EXIT_FAILED,
        out: '{"ok":false,"command":"wait","error":"UNSUPPORTED","reason":"the daemon does not advertise capacity-wait; a newer daemon answers wait --capacity"}',
      });
      expect(standIn.verbs()).toEqual([]);
    } finally {
      await standIn.close();
    }
  });

  test(
    "that goes away while a caller waits is DAEMON_LOST, and so is one that is gone when a caller starts",
    async () => {
      const { daemon } = await fullDaemon();
      const waiting = startCli(daemon, WAIT_CAPACITY);
      await untilHeld(daemon, 1);
      await daemon.stop();
      const lost = await waiting.run;
      expect(lost.exitCode).toBe(EXIT_FAILED);
      expect(JSON.parse(lost.stdout)).toMatchObject({ ok: false, command: "wait", error: "DAEMON_LOST" });
      const gone = await seatdAt(daemon.home.rootDir, [...WAIT_CAPACITY]);
      expect(gone.exitCode).toBe(EXIT_FAILED);
      expect(JSON.parse(gone.stdout)).toMatchObject({ ok: false, command: "wait", error: "DAEMON_LOST" });
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("a caller at the ceiling when the daemon quiesces", () => {
  test(
    "is answered QUIESCED at once, does not hold the quiesce, and a caller after it is answered QUIESCED too",
    async () => {
      const { daemon } = await fullDaemon();
      const waiting = startCli(daemon, WAIT_CAPACITY);
      await untilHeld(daemon, 1);
      const startedAt = daemon.root.clock.now();
      const quiet = unwrap(await drive(daemon.root, daemon.host.quiesce()));
      expect(quiet.isForced).not.toBe(true);
      expect(daemon.root.clock.now() - startedAt).toBeLessThan(QUIESCE_DEADLINE_MS);
      const held = await waiting.run;
      expect({ code: held.exitCode, out: held.stdout.trim() }).toEqual({
        code: EXIT_FAILED,
        out: QUIESCED_LINE,
      });
      const after = await seatd(daemon, WAIT_CAPACITY);
      expect({ code: after.exitCode, out: after.stdout.trim() }).toEqual({
        code: EXIT_FAILED,
        out: QUIESCED_LINE,
      });
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});
