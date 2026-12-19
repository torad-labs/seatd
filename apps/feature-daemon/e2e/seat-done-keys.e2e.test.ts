import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitAlive, awaitDelivery, awaitSeatGone } from "./_awaits.ts";
import {
  ACTUATED_OR_TERMINAL,
  appendTo,
  createFleetWorld,
  type FleetDaemon,
  SLOW_TEST_TIMEOUT_MS,
  TERMINAL_STATES,
  userTurn,
} from "./_fleet.ts";
import { unwrap } from "./_harness.ts";
import { deliverWork, resultOf, SEAT, seatClientOf, startConfirmingSeat, stopSeat } from "./_seat-done.ts";

/**
 * Idempotency key namespaces and rename retries around seat-done: explicit `seat_<episode>` keys stay apart from
 * auto-pinned named `workId` keys, and folding a rename preserves original addresses while aliasing both tagged and
 * untagged keys to the new name.
 */

const world = createFleetWorld();
afterEach(world.runAll);

async function sendAndConfirm(
  daemon: FleetDaemon,
  input: {
    readonly seat: string;
    readonly text: string;
    readonly idempotencyKey: string;
    readonly workId?: string | undefined;
    readonly transcript: string;
  },
): Promise<string> {
  const sent = unwrap(
    await daemon.host.sendMessage({
      seat: input.seat,
      text: input.text,
      idempotencyKey: input.idempotencyKey,
      ...(input.workId !== undefined && { workId: input.workId }),
    }),
  );
  await awaitDelivery(daemon, sent.messageId, { states: ACTUATED_OR_TERMINAL });
  await appendTo(input.transcript, userTurn(`host: ${input.text}`));
  expect((await awaitDelivery(daemon, sent.messageId, { states: TERMINAL_STATES })).state).toBe("confirmed");
  return sent.messageId;
}

test(
  "an explicit seat_<episode> untagged key and a named workId send with the same key stay in separate namespaces",
  async () => {
    const { daemon, transcript, token } = await startConfirmingSeat(world);
    const asSeat = await seatClientOf(world, { daemon, token });
    const running = await resultOf(daemon, { seat: SEAT });
    if (running.state !== "running" || running.episode === undefined) {
      throw new Error(`expected running seat with episode, got ${running.state}`);
    }

    const explicitFirst = await sendAndConfirm(daemon, {
      seat: running.episode,
      text: "hello builder",
      idempotencyKey: "k-shared",
      transcript,
    });
    const namedTagged = await sendAndConfirm(daemon, {
      seat: SEAT,
      text: "named work message",
      workId: "w1",
      idempotencyKey: "k-shared",
      transcript,
    });
    expect(namedTagged).not.toBe(explicitFirst);
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({ state: "running", workId: "w1" });

    // Retrying explicit seat_N answers the explicit receipt and leaves w1 intact; retrying named answers the named receipt.
    const explicitRetry = unwrap(
      await daemon.host.sendMessage({
        seat: running.episode,
        text: "hello builder",
        idempotencyKey: "k-shared",
      }),
    );
    expect(explicitRetry.messageId).toBe(explicitFirst);
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({ state: "running", workId: "w1" });

    const namedRetry = unwrap(
      await daemon.host.sendMessage({
        seat: SEAT,
        text: "named work message",
        workId: "w1",
        idempotencyKey: "k-shared",
      }),
    );
    expect(namedRetry.messageId).toBe(namedTagged);
    expect(unwrap(await asSeat.done({ result: "w1 finished", workId: "w1" })).isRepeated).toBe(false);
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "a named workId send followed by an explicit seat_<episode> send with the same key also stay apart",
  async () => {
    const { daemon, transcript, token } = await startConfirmingSeat(world);
    const asSeat = await seatClientOf(world, { daemon, token });
    const running = await resultOf(daemon, { seat: SEAT });
    if (running.state !== "running" || running.episode === undefined) {
      throw new Error(`expected running seat with episode, got ${running.state}`);
    }

    const namedFirst = await sendAndConfirm(daemon, {
      seat: SEAT,
      text: "hello builder",
      workId: "w2",
      idempotencyKey: "k-reverse",
      transcript,
    });
    const explicitSecond = await sendAndConfirm(daemon, {
      seat: running.episode,
      text: "explicit second message",
      idempotencyKey: "k-reverse",
      transcript,
    });
    expect(explicitSecond).not.toBe(namedFirst);
    expect(unwrap(await asSeat.done({ result: "plain done after explicit untagged" })).isRepeated).toBe(
      false,
    );
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "after renaming A to B and restarting B, retrying an untagged keyed message sent before or after the rename answers its original receipt",
  async () => {
    const renamed = "builder-renamed";
    const { daemon, transcript } = await startConfirmingSeat(world);

    const beforeRename = await sendAndConfirm(daemon, {
      seat: SEAT,
      text: "hello builder",
      idempotencyKey: "k-before-rename",
      transcript,
    });
    unwrap(await daemon.host.seatRename(SEAT, renamed));
    const afterRename = await sendAndConfirm(daemon, {
      seat: renamed,
      text: "untagged after rename",
      idempotencyKey: "k-after-rename",
      transcript,
    });

    await stopSeat(daemon, renamed);
    unwrap(await daemon.host.start({ seat: renamed }));
    await awaitAlive(daemon, renamed, { isAlive: true });

    expect(
      unwrap(
        await daemon.host.sendMessage({
          seat: renamed,
          text: "hello builder",
          idempotencyKey: "k-before-rename",
        }),
      ).messageId,
    ).toBe(beforeRename);
    expect(
      unwrap(
        await daemon.host.sendMessage({
          seat: renamed,
          text: "untagged after rename",
          idempotencyKey: "k-after-rename",
        }),
      ).messageId,
    ).toBe(afterRename);
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "after renaming A to B and spawning a replacement A, retrying a tagged keyed message addressed to A still answers the original receipt",
  async () => {
    const renamed = "builder-renamed";
    const { daemon, transcript, token } = await startConfirmingSeat(world);
    const key = "k-tagged-before-rename";
    const first = await deliverWork(daemon, { workId: "task-1", transcript, idempotencyKey: key });

    unwrap(await daemon.host.seatRename(SEAT, renamed));
    const asSeat = await seatClientOf(world, { daemon, token });
    unwrap(await asSeat.done({ result: "finished after rename", workId: "task-1" }));
    asSeat.close();
    await awaitSeatGone(daemon, renamed, { what: "the renamed seat ended by its own Done" });

    const scene = await world.newScene();
    unwrap(await daemon.host.declare({ seat: SEAT, provider: "claude", workDir: scene.workDir }));
    unwrap(await daemon.host.start({ seat: SEAT }));
    await awaitAlive(daemon, SEAT, { isAlive: true });

    const retryAtA = unwrap(
      await daemon.host.sendMessage({
        seat: SEAT,
        text: "hello builder",
        workId: "task-1",
        idempotencyKey: key,
      }),
    );
    expect(retryAtA.messageId).toBe(first);
    const replacementRun = await resultOf(daemon, { seat: SEAT });
    expect(replacementRun).toMatchObject({ state: "running", seat: SEAT });
    expect("workId" in replacementRun && replacementRun.workId !== undefined).toBe(false);

    const retryAtB = unwrap(
      await daemon.host.sendMessage({
        seat: renamed,
        text: "hello builder",
        workId: "task-1",
        idempotencyKey: key,
      }),
    );
    expect(retryAtB.messageId).toBe(first);
  },
  SLOW_TEST_TIMEOUT_MS,
);
