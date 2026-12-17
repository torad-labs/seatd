import { afterEach, describe, expect, test } from "bun:test";
import { encodeSpawned } from "@seatd/holder-protocol/holder-encoders";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import { type SessionPeerRig, sessionPeerRig } from "#adapters/terminal-holder/_holder-session-peer.ts";
import { waitFor } from "#adapters/terminal-holder/_holder-wait-peer.ts";
import { createTerminalHolderAdapter } from "#adapters/terminal-holder/terminal-holder.adapter.ts";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { HUNG_UP_UNSEEN, RETRIES_IN_THE_WINDOW, specFor } from "#features/seats/_held-terminals-world.ts";
import {
  createHeldTerminals,
  DEFAULT_HOLDING_LIMITS,
  type HeldTerminals,
} from "#features/seats/held-terminals.service.ts";
import type { SeatExit } from "#features/seats/seat.types.ts";
import type { SeatProcess } from "#features/seats/seat-launcher.port.ts";

/*
 * Whether the terminal holder's process is still there, as the daemon asks it once the holder has not answered for
 * the whole reconnect window (20-terminal-holder.md section 6.4), through the host's own answer about a real process.
 * The holder is the one edge stood in for: a framed peer on the holder's socket, whose welcome names a real process
 * of this test's as the holder's. The seats end at the first retry past the window when that process is gone, live on
 * while it runs, and live on when the host cannot say, which is reported and never read as gone. A welcome whose pid
 * could name no process is a broken line from the holder, and keeps the answer it always had: its seats end.
 */

/** The first process, which this user may not signal: the host will not say whether it is the holder. */
const INIT_PID = 1;
/** A pid no kernel gives a process: one past what `pid_t` holds. */
const PAST_LARGEST_PID = 2_147_483_648;
/** Long enough that a seat the holding ended has had its exit delivered. */
const SETTLE_MS = 50;
const SEAT = "eli-1";
const DROPPED = "the connection to the terminal holder dropped; reconnecting";
const ENDED = "the terminal holder stayed unreachable; every seat it held has ended";

/** Real processes this file started, ended after each test. */
const started: Bun.Subprocess[] = [];

afterEach(async () => {
  for (const child of started.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
});

/** A real process of this test's that the holder's welcome names as the holder. */
function standIn(): Bun.Subprocess {
  const child = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  started.push(child);
  return child;
}

/** The holding, and the one seat started on it. */
interface Held {
  readonly holding: HeldTerminals;
  readonly seat: SeatProcess;
}

/** The daemon's held terminals over the rig's holder, with one seat started on it. */
async function heldSeat(rig: SessionPeerRig): Promise<Held> {
  const { logger } = rig;
  const holder = createTerminalHolderAdapter({
    ...rig,
    isManaged: true,
    holderMissing: "seatd-holder.service is not running",
    logger,
  });
  const holding = createHeldTerminals({
    holder,
    clock: rig.clock,
    logger,
    limits: DEFAULT_HOLDING_LIMITS,
    processes: createProcessSignals({ facts: hostFacts() }),
  });
  const taking = holding.takeOver();
  const peer = await rig.peer();
  peer.handOver();
  const taken = await taking;
  if (!taken.ok) {
    holding.detach();
    throw new Error(taken.error.reason);
  }
  const starting = holding.launcher.spawn(specFor(SEAT));
  const request = await waitFor(() => peer.messages.find((message) => message.kind === "spawn"));
  peer.send(encodeSpawned({ request: request.request, id: 1, pid: 5150 }));
  const spawned = await starting;
  if (!spawned.ok) {
    holding.detach();
    throw new Error(spawned.error.reason);
  }
  return { holding, seat: spawned.value };
}

/** Whether the seat's exit has come, and which. */
async function exitSoFar(seat: SeatProcess): Promise<SeatExit | "running"> {
  return await Promise.race([seat.exited, Bun.sleep(SETTLE_MS).then(() => "running" as const)]);
}

/** One retry's timer fires, and its connect is refused before the next is set. */
async function oneRetry(rig: SessionPeerRig, ms: number): Promise<void> {
  rig.clock.advance(ms);
  await waitFor(() => rig.clock.pendingTimers === 1 || undefined);
}

/** The holder stops answering, and its connection drops: the outage begins. */
async function holderLost(rig: SessionPeerRig): Promise<void> {
  await rig.refuse();
  await waitFor(() => rig.logger.lines().find((line) => line.message === DROPPED));
  await waitFor(() => rig.clock.pendingTimers === 1 || undefined);
}

/** Every retry inside the window, the last one before the one that crosses it. */
async function retriesInsideTheWindow(rig: SessionPeerRig): Promise<void> {
  for (let attempt = 1; attempt < RETRIES_IN_THE_WINDOW; attempt += 1) {
    await oneRetry(rig, DEFAULT_HOLDING_LIMITS.retryMs);
  }
}

function warningsSaying(rig: SessionPeerRig, words: string): number {
  return rig.logger.lines().filter((line) => line.level === "warn" && line.message.includes(words)).length;
}

describe("a holder unreachable past the reconnect window, whose process the host says is gone or alive", () => {
  test("a holder process that is gone ends every seat at the first retry past the window, as before", async () => {
    const holderProcess = standIn();
    holderProcess.kill("SIGKILL");
    await holderProcess.exited;
    await using rig = await sessionPeerRig({ holderPid: holderProcess.pid });
    const { holding, seat } = await heldSeat(rig);
    using lifetime = new DisposableStack();
    lifetime.defer(() => holding.detach());

    await holderLost(rig);
    await retriesInsideTheWindow(rig);
    expect(await exitSoFar(seat)).toBe("running");
    await oneRetry(rig, DEFAULT_HOLDING_LIMITS.retryMs);

    expect(await exitSoFar(seat)).toEqual(HUNG_UP_UNSEEN);
    expect(rig.logger.errors()).toContain(ENDED);
  });

  test("a holder process that still runs keeps every seat past the window, and its end is seen at the next retry", async () => {
    const holderProcess = standIn();
    await using rig = await sessionPeerRig({ holderPid: holderProcess.pid });
    const { holding, seat } = await heldSeat(rig);
    using lifetime = new DisposableStack();
    lifetime.defer(() => holding.detach());

    await holderLost(rig);
    await retriesInsideTheWindow(rig);
    await oneRetry(rig, DEFAULT_HOLDING_LIMITS.retryMs);
    await oneRetry(rig, DEFAULT_HOLDING_LIMITS.backgroundRetryMs);

    expect(await exitSoFar(seat)).toBe("running");
    expect(warningsSaying(rig, "its process is still alive")).toBe(1);
    expect(rig.logger.errors()).not.toContain(ENDED);

    holderProcess.kill("SIGKILL");
    await holderProcess.exited;
    await oneRetry(rig, DEFAULT_HOLDING_LIMITS.backgroundRetryMs);
    expect(await exitSoFar(seat)).toEqual(HUNG_UP_UNSEEN);
    expect(rig.logger.errors()).toContain(ENDED);
  });
});

describe("a holder unreachable past the reconnect window, whose process the host cannot answer for", () => {
  test("keeps every seat, and the log says its process is unknown", async () => {
    await using rig = await sessionPeerRig({ holderPid: INIT_PID });
    const { holding, seat } = await heldSeat(rig);
    using lifetime = new DisposableStack();
    lifetime.defer(() => holding.detach());

    await holderLost(rig);
    await retriesInsideTheWindow(rig);
    await oneRetry(rig, DEFAULT_HOLDING_LIMITS.retryMs);
    await oneRetry(rig, DEFAULT_HOLDING_LIMITS.backgroundRetryMs);

    expect(await exitSoFar(seat)).toBe("running");
    expect(rig.logger.errors()).not.toContain(ENDED);
    expect(warningsSaying(rig, "cannot be told")).toBe(1);
  });
});

describe("a holder whose welcome names a pid no process can have, unreachable past the window", () => {
  test("ends every seat at the first retry past the window, as before: a broken welcome is not an unknown answer", async () => {
    await using rig = await sessionPeerRig({ holderPid: PAST_LARGEST_PID });
    const { holding, seat } = await heldSeat(rig);
    using lifetime = new DisposableStack();
    lifetime.defer(() => holding.detach());

    await holderLost(rig);
    await retriesInsideTheWindow(rig);
    expect(await exitSoFar(seat)).toBe("running");
    await oneRetry(rig, DEFAULT_HOLDING_LIMITS.retryMs);

    expect(await exitSoFar(seat)).toEqual(HUNG_UP_UNSEEN);
    expect(rig.logger.errors()).toContain(ENDED);
  });
});
