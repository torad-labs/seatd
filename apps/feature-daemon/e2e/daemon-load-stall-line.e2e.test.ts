import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { afterAll, beforeAll, describe, expect, test } from "@seatd/host/_linux-tests";
import { holdMainThread, type MainThreadHold } from "@seatd/host/linux/_main-thread-hold";
import { notificationSocket } from "@seatd/host/linux/_notify-socket";
import { readWaitForResult } from "@seatd/protocol/verb-channels";
import { bootPlainDaemon, type LogLine, type PlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";

/*
 * When the daemon's main loop runs more than 5 s late, its log says so once the loop runs again
 * (19-contracts.md, section 10.1). Isolated daemons, started from source on private roots, each with a watchdog
 * armed as systemd arms one and a receiver of the test's own where systemd's socket would be. One, with a watchdog of
 * 40 s, is made late by stopping it with SIGSTOP and continuing it. The other beats every second, and only its main
 * thread is held, with ptrace, while its other threads go on running: the beat stays on the main loop, so no beat
 * reaches the socket meanwhile, which freezing the whole process could not show.
 */

const WATCHDOG_USEC = 40_000_000;
const WATCHDOG_LIMIT_MS = 40_000;
const STOP_MS = 8000;
const SHORT_STOP_MS = 6000;
const QUIET_MS = 3000;
const WAIT_MS = 15_000;
const SETTLE_MS = 1500;
const POLL_MS = 100;
const WAITING_MS = 120_000;
const TEST_MS = 60_000;
/** The held daemon's watchdog: a limit of 3 s, so it beats every second. */
const BEATING_WATCHDOG_USEC = 3_000_000;
const BEATING_LIMIT_MS = 3000;
const HOLD_MS = 8000;
const RECEIVE_MS = 50;
/** A beat this close to the hold's start may have been sent before it, and one this close to its end, after it. */
const HOLD_EDGES = { start: 300, end: 100 };
const HOLD_SETUP_MS = 60_000;
/** The lateness a stop of STOP_MS is read as, and the share of the watchdog's limit it is. */
const LATE_RANGE = { low: 7000, high: 11_000 };
const SHARE_RANGE = { low: 0.17, high: 0.28 };
const SHORT_LATE_RANGE = { low: 5000, high: 9000 };

let daemon: PlainDaemon;
let receiver: ReturnType<typeof notificationSocket>;

/** What the daemon whose main thread was held did: the hold, the warnings after it, and when each beat arrived. */
interface HeldRun {
  readonly hold: MainThreadHold;
  readonly warnings: LogLine[];
  /** When each watchdog beat reached the socket, by the epoch millisecond. */
  readonly beats: number[];
}

type HeldRunOutcome =
  | { readonly ok: true; readonly value: HeldRun }
  | { readonly ok: false; readonly error: unknown };

/**
 * The held daemon's run, started with the file: it waits a long hold in real time on a daemon of its own, so it runs while
 * the stopped daemon's tests wait theirs instead of after them (a check machine at 2 CPUs took 51 s over this file).
 */
let heldRun: Promise<HeldRunOutcome>;

async function warningsFrom(from: number, of: PlainDaemon = daemon): Promise<LogLine[]> {
  return (await of.logLines()).slice(from).filter((line) => line.level === "warn");
}

/** Waits until a beat received at `atMs` or later is in, or WAIT_MS passes and the run's tests say what is missing. */
async function beatSince(beats: readonly number[], atMs: number): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!beats.some((at) => at >= atMs) && Date.now() < deadline) {
    await Bun.sleep(POLL_MS);
  }
}

/** Waits until at least `count` warnings follow `from`, and a moment more, and answers every one of them. */
async function warningsAfter(from: number, count: number, of: PlainDaemon = daemon): Promise<LogLine[]> {
  const deadline = Date.now() + WAIT_MS;
  while ((await warningsFrom(from, of)).length < count && Date.now() < deadline) {
    await Bun.sleep(POLL_MS);
  }
  await Bun.sleep(SETTLE_MS);
  return await warningsFrom(from, of);
}

async function stopFor(ms: number): Promise<void> {
  process.kill(daemon.pid, "SIGSTOP");
  try {
    await Bun.sleep(ms);
  } finally {
    process.kill(daemon.pid, "SIGCONT");
  }
}

async function connectToDaemon(replyTimeoutMs: number): Promise<SeatdClient> {
  const connected = await createSeatdClient({
    socketPath: daemon.socketPath,
    token: daemon.token,
    replyTimeoutMs,
  });
  if (!connected.ok) {
    throw new Error(connected.error.reason);
  }
  return connected.value;
}

async function runHeldDaemon(): Promise<HeldRun> {
  using beating = notificationSocket();
  const watchdog = Object.fromEntries([
    ["NOTIFY_SOCKET", beating.path],
    ["WATCHDOG_USEC", String(BEATING_WATCHDOG_USEC)],
  ]);
  const held = await bootPlainDaemon(await plainPlace("private"), watchdog);
  const beats: number[] = [];
  const receiving = setInterval(() => {
    const at = Date.now();
    const beatsNow = beating.readAll().filter((message) => message.includes("WATCHDOG=1"));
    beats.push(...beatsNow.map(() => at));
  }, RECEIVE_MS);
  try {
    await beatSince(beats, 0);
    const from = (await held.logLines()).length;
    const hold = await holdMainThread(held.pid, HOLD_MS);
    await beatSince(beats, hold.releasedAt - HOLD_EDGES.end);
    return { hold, warnings: await warningsAfter(from, 1, held), beats };
  } finally {
    clearInterval(receiving);
    await held.close();
    await removePlace(held.place);
  }
}

async function startHeldDaemon(): Promise<HeldRunOutcome> {
  try {
    return { ok: true, value: await runHeldDaemon() };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

beforeAll(async () => {
  heldRun = startHeldDaemon();
  receiver = notificationSocket();
  const watchdog = Object.fromEntries([
    ["NOTIFY_SOCKET", receiver.path],
    ["WATCHDOG_USEC", String(WATCHDOG_USEC)],
  ]);
  daemon = await bootPlainDaemon(await plainPlace("private"), watchdog);
  // The daemon starts its loop watch in the step that says it is ready: a stop before then would go unseen.
  while (!receiver.readAll().some((message) => message.includes("READY=1"))) {
    await Bun.sleep(POLL_MS);
  }
});

afterAll(async () => {
  await daemon?.close();
  receiver?.[Symbol.dispose]();
  await removePlace(daemon?.place);
});

// First, while no request has been made of this daemon: the warning counts every verb since the watch last looked.
test(
  "stopped for 8 s while it answers a waitFor, it writes one warning once continued: how late, the verb, and the share of its watchdog",
  async () => {
    const waiter = await connectToDaemon(WAITING_MS);
    const waited = waiter.call("waitFor", {
      args: { channel: "nobody-signals", timeoutMs: WAITING_MS },
      read: readWaitForResult,
    });
    try {
      // The daemon reads its sockets in the order bytes reached them: once it has answered a later connection's
      // hello, it holds the wait. A hello is no verb, so the warning counts the wait alone.
      (await connectToDaemon(WAITING_MS)).close();
      const from = (await daemon.logLines()).length;
      await stopFor(STOP_MS);
      const warnings = await warningsAfter(from, 1);
      expect(warnings).toHaveLength(1);
      const [line] = warnings;
      expect(line?.lateMs).toBeWithin(LATE_RANGE.low, LATE_RANGE.high);
      expect(line?.verbs).toEqual({ waitFor: 1 });
      expect(line?.watchdogLimitMs).toBe(WATCHDOG_LIMIT_MS);
      expect(line?.watchdogShare).toBeWithin(SHARE_RANGE.low, SHARE_RANGE.high);
      expect(line?.message).toContain("waitFor");
    } finally {
      waiter.close();
      await waited;
    }
  },
  TEST_MS,
);

test(
  "stopped twice, it writes two warnings",
  async () => {
    const from = (await daemon.logLines()).length;
    await stopFor(SHORT_STOP_MS);
    // The first warning is written before the daemon is stopped again, or the two stops could read as one.
    await warningsAfter(from, 1);
    await stopFor(SHORT_STOP_MS);
    const warnings = await warningsAfter(from, 2);
    expect(warnings).toHaveLength(2);
    for (const line of warnings) {
      expect(line.lateMs).toBeWithin(SHORT_LATE_RANGE.low, SHORT_LATE_RANGE.high);
    }
  },
  TEST_MS,
);

test("a daemon answering ordinary requests, never late, writes no warning", async () => {
  const from = (await daemon.logLines()).length;
  const until = Date.now() + QUIET_MS;
  let failed = 0;
  while (Date.now() < until) {
    const answers = [await daemon.host.whoami(), await daemon.host.list()];
    failed += answers.filter((answer) => !answer.ok).length;
  }
  expect(failed).toBe(0);
  expect(await warningsFrom(from)).toEqual([]);
});

describe("a daemon whose main thread alone is held for 8 s", () => {
  let hold: MainThreadHold;
  let warnings: LogLine[] = [];
  let beats: number[] = [];

  beforeAll(async () => {
    const outcome = await heldRun;
    if (!outcome.ok) {
      throw outcome.error;
    }
    ({ hold, warnings, beats } = outcome.value);
  }, HOLD_SETUP_MS);

  test("its other threads go on running, and no watchdog beat reaches the socket while it is held", () => {
    expect(hold.otherThreads).toBeGreaterThan(0);
    expect(hold.otherThreadsStopped).toBeLessThan(hold.otherThreads);
    expect(
      beats.filter((at) => at >= hold.heldAt - BEATING_LIMIT_MS && at < hold.heldAt).length,
    ).toBeGreaterThan(0);
    const during = beats.filter(
      (at) => at > hold.heldAt + HOLD_EDGES.start && at < hold.releasedAt - HOLD_EDGES.end,
    );
    expect(during).toEqual([]);
  });

  test("once it is released, the beats resume within the watchdog's limit", () => {
    const after = beats.filter(
      (at) => at >= hold.releasedAt - HOLD_EDGES.end && at <= hold.releasedAt + BEATING_LIMIT_MS,
    );
    expect(after.length).toBeGreaterThan(0);
  });

  test("once it is released, it writes one warning naming about 8 s", () => {
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.lateMs).toBeWithin(LATE_RANGE.low, LATE_RANGE.high);
  });
});
