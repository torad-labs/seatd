import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitAlive, awaitDelivery, awaitSeatGone } from "./_awaits.ts";
import { ACTUATED_OR_TERMINAL, createFleetWorld, type FleetDaemon, SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";
import { drive, refusalOf, unwrap } from "./_harness.ts";
import { deliverWork, resultOf, SEAT, seatClientOf, startConfirmingSeat, stopSeat } from "./_seat-done.ts";

/**
 * The messages around a Done: a retry of an accepted message is answered while the seat closes, a work id stays with
 * the run it was asked of, a message typed into an earlier run is not this run's, and the latest accepted message
 * defines the run's current work.
 */

const world = createFleetWorld();
afterEach(world.runAll);

/** Long enough that the run started after it is later, on the manual clock, than anything typed before it. */
const BEFORE_RESTART_MS = 1000;

/** Restarts the seat as its owner would, and answers the new run's seat token once it runs. */
async function restartSeat(daemon: FleetDaemon): Promise<string> {
  const restarted = unwrap(await drive(daemon.root, daemon.host.restart(SEAT)));
  await awaitAlive(daemon, SEAT, { isAlive: true });
  return restarted.token;
}

test(
  "a retry of an accepted message answers its receipt again while the seat is closing and after it stopped, and a new message is refused",
  async () => {
    const { daemon, transcript, token } = await startConfirmingSeat(world);
    const asSeat = await seatClientOf(world, { daemon, token });
    const key = "send-task-1";
    const first = await deliverWork(daemon, { workId: "task-1", transcript, idempotencyKey: key });
    unwrap(await asSeat.done({ result: "task 1 is done", workId: "task-1" }));

    // The caller keeps its connection and the clock stands still: the run is closing, not yet stopped.
    const message = { seat: SEAT, text: "hello builder", workId: "task-1" };
    const retried = unwrap(await daemon.host.sendMessage({ ...message, idempotencyKey: key }));
    expect(retried.messageId).toBe(first);
    const fresh = refusalOf(await daemon.host.sendMessage({ ...message, idempotencyKey: "send-task-2" }));
    expect(fresh.reason).toStartWith("seat-closing:");
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({ state: "done", workId: "task-1" });

    // Once the run has stopped, the retry still answers the message the run was asked, and queues nothing new.
    asSeat.close();
    await awaitSeatGone(daemon, SEAT, { what: "the seat ended by its own Done" });
    const afterStop = unwrap(await daemon.host.sendMessage({ ...message, idempotencyKey: key }));
    expect(afterStop.messageId).toBe(first);
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "a message with a work id reaches only the run it was asked of: after a restart it fails, and the new run is not bound to it",
  async () => {
    const { daemon } = await startConfirmingSeat(world);
    const sent = unwrap(
      await daemon.host.sendMessage({ seat: SEAT, text: "hello builder", workId: "task-1" }),
    );
    const token = await restartSeat(daemon);

    const settled = await awaitDelivery(daemon, sent.messageId, { states: ACTUATED_OR_TERMINAL });
    expect(settled).toMatchObject({ state: "failed", attempts: 0, failureReason: "seat gone" });
    const now = await resultOf(daemon, { seat: SEAT });
    expect(now).toMatchObject({ state: "running" });
    expect("workId" in now && now.workId !== undefined).toBe(false);
    const asSeat = await seatClientOf(world, { daemon, token });
    expect(refusalOf(await asSeat.done({ result: "built", workId: "task-1" })).reason).toStartWith(
      "work-mismatch:",
    );
    expect(unwrap(await asSeat.done({ result: "nothing was asked of this run" })).isRepeated).toBe(false);
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "a message typed into the run before a restart is not counted against the run after it",
  async () => {
    const { daemon } = await startConfirmingSeat(world);
    const sent = unwrap(await daemon.host.sendMessage({ seat: SEAT, text: "hello builder" }));
    expect((await awaitDelivery(daemon, sent.messageId, { states: ACTUATED_OR_TERMINAL })).state).toBe(
      "actuated",
    );
    daemon.root.clock.advance(BEFORE_RESTART_MS);
    const token = await restartSeat(daemon);

    const asSeat = await seatClientOf(world, { daemon, token });
    expect(unwrap(await asSeat.done({ result: "the new run's own answer" })).isRepeated).toBe(false);
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "a follow-up without a work id clears the run's work, so a late Done for the earlier work is refused as superseded",
  async () => {
    const { daemon, transcript, token } = await startConfirmingSeat(world);
    const asSeat = await seatClientOf(world, { daemon, token });
    await deliverWork(daemon, { workId: "task-1", transcript });
    unwrap(await daemon.host.sendMessage({ seat: SEAT, text: "and now something else" }));

    const now = await resultOf(daemon, { seat: SEAT });
    expect(now).toMatchObject({ state: "running" });
    expect("workId" in now && now.workId !== undefined).toBe(false);
    expect(refusalOf(await asSeat.done({ result: "task 1 is done", workId: "task-1" })).reason).toStartWith(
      "work-superseded:",
    );
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "a retry of a message with a work id after a restart answers its first receipt and sends nothing to the new run",
  async () => {
    const { daemon, transcript } = await startConfirmingSeat(world);
    const key = "send-task-1";
    const first = await deliverWork(daemon, { workId: "task-1", transcript, idempotencyKey: key });
    await restartSeat(daemon);

    const message = { seat: SEAT, text: "hello builder", workId: "task-1", idempotencyKey: key };
    expect(unwrap(await daemon.host.sendMessage(message)).messageId).toBe(first);
    const now = await resultOf(daemon, { seat: SEAT });
    expect(now).toMatchObject({ state: "running" });
    expect("workId" in now && now.workId !== undefined).toBe(false);

    await stopSeat(daemon, SEAT);
    expect(unwrap(await daemon.host.sendMessage(message)).messageId).toBe(first);
  },
  SLOW_TEST_TIMEOUT_MS,
);
