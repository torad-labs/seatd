import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitAlive, awaitDelivery, awaitHold, awaitSeatGone } from "./_awaits.ts";
import {
  ACTUATED_OR_TERMINAL,
  appendTo,
  createFleetWorld,
  DELIVERY_SCRIPT,
  type FleetDaemon,
  SLOW_TEST_TIMEOUT_MS,
  TERMINAL_STATES,
  userTurn,
} from "./_fleet.ts";
import { drive, refusalOf, scriptOf, unwrap } from "./_harness.ts";
import {
  declareAndStart,
  deliverWork,
  resultOf,
  SEAT,
  seatClientOf,
  startConfirmingSeat,
  stopSeat,
} from "./_seat-done.ts";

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
  "Done records the work, refuses new messages while closing and preserves retries through stop",
  async () => {
    const { daemon, transcript, token } = await startConfirmingSeat(world);
    const asSeat = await seatClientOf(world, { daemon, token });
    const key = "send-task-1";
    const first = await deliverWork(daemon, { workId: "task-1", transcript, idempotencyKey: key });
    const receipt = unwrap(await asSeat.done({ result: "task 1 is done", workId: "task-1" }));
    expect(receipt).toMatchObject({ seat: SEAT, workId: "task-1", isRepeated: false });

    // The caller keeps its connection and the clock stands still: the run is closing, not yet stopped.
    const message = { seat: SEAT, text: "hello builder", workId: "task-1" };
    const retried = unwrap(await daemon.host.sendMessage({ ...message, idempotencyKey: key }));
    expect(retried.messageId).toBe(first);
    const fresh = refusalOf(await daemon.host.sendMessage({ ...message, idempotencyKey: "send-task-2" }));
    expect(fresh.error).toBe("BACKEND_DENIED");
    expect(fresh.reason).toStartWith("seat-closing:");
    const late = refusalOf(await daemon.host.sendMessage({ seat: SEAT, text: "too late", workId: "task-2" }));
    expect(late.error).toBe("BACKEND_DENIED");
    expect(late.reason).toStartWith("seat-closing:");
    expect(refusalOf(await daemon.host.sendMessage({ seat: SEAT, text: "too late" })).reason).toStartWith(
      "seat-closing:",
    );
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({ state: "done", workId: "task-1" });

    // Once the run has stopped, the retry still answers the message the run was asked, and queues nothing new.
    asSeat.close();
    await awaitSeatGone(daemon, SEAT, { what: "the seat ended by its own Done" });
    const afterStop = unwrap(await daemon.host.sendMessage({ ...message, idempotencyKey: key }));
    expect(afterStop.messageId).toBe(first);
    expect(await resultOf(daemon, { seat: SEAT, episode: receipt.episode })).toMatchObject({
      state: "done",
      result: "task 1 is done",
      workId: "task-1",
    });
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "a message with a work id reaches only the run it was asked of: after a restart it fails, and the new run is not bound to it",
  async () => {
    // Keep the first run ineligible until replacement. A clear input could take the work before restart.
    const scene = await world.newScene();
    const draft = scriptOf(["draft"]);
    const clear = scriptOf(DELIVERY_SCRIPT);
    let script = draft;
    const daemon = await world.boot(scene.home, {
      scriptFor: (spec: Parameters<typeof script>[0]) => script(spec),
      storage: "sqlite-file",
    });
    await declareAndStart(daemon, { seat: SEAT, workDir: scene.workDir });
    const sent = unwrap(
      await daemon.host.sendMessage({ seat: SEAT, text: "hello builder", workId: "task-1" }),
    );
    await awaitHold(daemon, sent.messageId, { waitsFor: "screen-holds-text" });
    script = clear;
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
  "a follow-up without a work id clears the run's work, so a late Done for the earlier work is refused as superseded, and a plain Done is accepted once it is delivered",
  async () => {
    const { daemon, transcript, token } = await startConfirmingSeat(world);
    const asSeat = await seatClientOf(world, { daemon, token });
    await deliverWork(daemon, { workId: "task-1", transcript });
    const followUp = unwrap(await daemon.host.sendMessage({ seat: SEAT, text: "and now something else" }));

    const now = await resultOf(daemon, { seat: SEAT });
    expect(now).toMatchObject({ state: "running" });
    expect("workId" in now && now.workId !== undefined).toBe(false);
    expect(refusalOf(await asSeat.done({ result: "task 1 is done", workId: "task-1" })).reason).toStartWith(
      "work-superseded:",
    );
    expect(refusalOf(await asSeat.done({ result: "all done" })).reason).toStartWith("undelivered-work:");

    await awaitDelivery(daemon, followUp.messageId, { states: ACTUATED_OR_TERMINAL });
    await appendTo(transcript, userTurn("host: and now something else"));
    expect((await awaitDelivery(daemon, followUp.messageId, { states: TERMINAL_STATES })).state).toBe(
      "confirmed",
    );

    const receipt = unwrap(await asSeat.done({ result: "all done" }));
    expect(receipt).toMatchObject({ isRepeated: false, workId: undefined });
    asSeat.close();
    await awaitSeatGone(daemon, SEAT, { what: "the seat ended by its plain Done" });
    expect(await resultOf(daemon, { seat: SEAT, episode: receipt.episode })).toMatchObject({
      state: "done",
      result: "all done",
    });
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "a name-addressed idempotency key answers the first message regardless of whether the first send or the retry carried a work id",
  async () => {
    const { daemon, transcript, token } = await startConfirmingSeat(world);
    const asSeat = await seatClientOf(world, { daemon, token });

    const taggedFirst = await deliverWork(daemon, {
      workId: "task-1",
      transcript,
      idempotencyKey: "tagged-first",
    });
    expect(
      unwrap(
        await daemon.host.sendMessage({ seat: SEAT, text: "hello builder", idempotencyKey: "tagged-first" }),
      ).messageId,
    ).toBe(taggedFirst);
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({ state: "running", workId: "task-1" });

    const untagged = unwrap(
      await daemon.host.sendMessage({ seat: SEAT, text: "untagged first", idempotencyKey: "untagged-first" }),
    );
    await awaitDelivery(daemon, untagged.messageId, { states: ACTUATED_OR_TERMINAL });
    await appendTo(transcript, userTurn("host: untagged first"));
    expect((await awaitDelivery(daemon, untagged.messageId, { states: TERMINAL_STATES })).state).toBe(
      "confirmed",
    );
    expect(
      unwrap(
        await daemon.host.sendMessage({
          seat: SEAT,
          text: "untagged first",
          workId: "task-2",
          idempotencyKey: "untagged-first",
        }),
      ).messageId,
    ).toBe(untagged.messageId);
    const afterRetry = await resultOf(daemon, { seat: SEAT });
    expect(afterRetry).toMatchObject({ state: "running" });
    expect("workId" in afterRetry && afterRetry.workId !== undefined).toBe(false);

    unwrap(await asSeat.done({ result: "finished" }));
    expect(
      unwrap(
        await daemon.host.sendMessage({ seat: SEAT, text: "hello builder", idempotencyKey: "tagged-first" }),
      ).messageId,
    ).toBe(taggedFirst);
    expect(
      unwrap(
        await daemon.host.sendMessage({
          seat: SEAT,
          text: "untagged first",
          workId: "task-2",
          idempotencyKey: "untagged-first",
        }),
      ).messageId,
    ).toBe(untagged.messageId);
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "after a renamed seat's run ends, a retry addressed by its new name answers the first message and sends nothing to a later run",
  async () => {
    const renamed = "builder-renamed";
    const { daemon, transcript, token } = await startConfirmingSeat(world);
    unwrap(await daemon.host.seatRename(SEAT, renamed));
    const key = "send-after-rename";
    const sent = unwrap(
      await daemon.host.sendMessage({
        seat: renamed,
        text: "hello builder",
        workId: "task-1",
        idempotencyKey: key,
      }),
    );
    await awaitDelivery(daemon, sent.messageId, { states: ACTUATED_OR_TERMINAL });
    await appendTo(transcript, userTurn("host: hello builder"));
    expect((await awaitDelivery(daemon, sent.messageId, { states: TERMINAL_STATES })).state).toBe(
      "confirmed",
    );

    const asSeat = await seatClientOf(world, { daemon, token });
    unwrap(await asSeat.done({ result: "done under new name", workId: "task-1" }));
    asSeat.close();
    await awaitSeatGone(daemon, renamed, { what: "the renamed seat ended by its own Done" });

    const message = { seat: renamed, text: "hello builder", workId: "task-1", idempotencyKey: key };
    expect(unwrap(await daemon.host.sendMessage(message)).messageId).toBe(sent.messageId);

    unwrap(await daemon.host.start({ seat: renamed }));
    expect(unwrap(await daemon.host.sendMessage(message)).messageId).toBe(sent.messageId);
    const nextRun = await resultOf(daemon, { seat: renamed });
    expect(nextRun).toMatchObject({ state: "running", seat: renamed });
    expect("workId" in nextRun && nextRun.workId !== undefined).toBe(false);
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
