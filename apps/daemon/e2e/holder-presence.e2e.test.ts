import { expect, test } from "bun:test";
import {
  type SessionPeerRig,
  sessionPeerRig,
  waitFor,
} from "#adapters/terminal-holder/_holder-session-peer.ts";
import { HUNG_UP_UNSEEN, RETRIES_IN_THE_WINDOW } from "#features/seats/_held-terminals-world.ts";
import { DEFAULT_HOLDING_LIMITS } from "#features/seats/held-terminals.service.ts";
import type { SeatExit } from "#features/seats/seat.types.ts";
import type { SeatProcess } from "#features/seats/seat-launcher.port.ts";
import { startOn, takeOver } from "./_scripted-holder.ts";

/*
 * What a daemon does with its seats once the terminal holder has refused it for the whole reconnect window and its
 * process is gone, as the host itself answers for a real pid. The holder is the one edge stood in for: a framed peer
 * on the holder's socket. The seats end at the first retry past the window, not before. A welcome whose pid could
 * name no process is a broken line from the holder, and its seats end the same way.
 */

/** A pid no kernel gives a process: one past what `pid_t` holds. */
const PAST_LARGEST_PID = 2_147_483_648;
/** Long enough that a seat the holding ended has had its exit delivered. */
const SETTLE_MS = 50;
const DROPPED = "the connection to the terminal holder dropped; reconnecting";
const ENDED = "the terminal holder stayed unreachable; every seat it held has ended";

/** Whether the seat's exit has come, and which. */
async function exitSoFar(seat: SeatProcess): Promise<SeatExit | "running"> {
  return await Promise.race([seat.exited, Bun.sleep(SETTLE_MS).then(() => "running" as const)]);
}

/** One retry's timer fires, and its connect is refused before the next is set. */
async function oneRetry(rig: SessionPeerRig): Promise<void> {
  rig.clock.advance(DEFAULT_HOLDING_LIMITS.retryMs);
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
    await oneRetry(rig);
  }
}

test("a dead or impossible holder pid ends seats only on the first retry past the window", async () => {
  const gone = Bun.spawn(["true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await gone.exited;
  for (const holderPid of [gone.pid, PAST_LARGEST_PID]) {
    await using rig = await sessionPeerRig({ holderPid });
    const holding = await takeOver(rig);
    using lifetime = new DisposableStack();
    lifetime.defer(() => holding.detach());
    using seat = await startOn(holding, { peer: await rig.peer(), seat: "lab-1" });

    await holderLost(rig);
    await retriesInsideTheWindow(rig);
    expect(await exitSoFar(seat), `pid ${holderPid}`).toBe("running");
    await oneRetry(rig);

    expect(await exitSoFar(seat), `pid ${holderPid}`).toEqual(HUNG_UP_UNSEEN);
    expect(rig.logger.errors(), `pid ${holderPid}`).toContain(ENDED);
  }
});
