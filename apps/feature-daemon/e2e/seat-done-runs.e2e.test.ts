import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { awaitDelivery, awaitSeatGone } from "./_awaits.ts";
import { bootWithWorkDir, isSeatAlive } from "./_cli.ts";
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
import {
  claudeTranscriptPath,
  lastSpecOf,
  pinnedSessionOf,
  refusalOf,
  scriptOf,
  unwrap,
} from "./_harness.ts";
import { declareAndStart, resultOf, SEAT, seatClientOf, stopSeat } from "./_seat-done.ts";

/**
 * Each run of a seat answers for itself: a result is read by episode after the name is reused, a long idle seat is
 * never closed, and a work id binds a Done to the work the seat was last asked for.
 */

const world = createFleetWorld();
afterEach(world.runAll);

const QUIET = scriptOf(["ok\r\n"]);
/**
 * How long the idle seat is left, in slices of the manual clock, and how long each slice is. A slice stays under
 * the authenticated idle timeout so the host's own connection, which reads the seat every slice, stays open.
 */
const IDLE_SLICES = 60;
const IDLE_SLICE_MS = 60_000;
/** The stamped text the delivery script echoes, which the transcript records to confirm the message. */
const DELIVERED_TEXT = "host: hello builder";

/** Sends the work to the seat, and confirms it as the harness does, by recording the turn in its transcript. */
async function deliverWork(
  daemon: FleetDaemon,
  input: { workId: string; transcript: string },
): Promise<void> {
  const sent = unwrap(
    await daemon.host.sendMessage({ seat: SEAT, text: "hello builder", workId: input.workId }),
  );
  await awaitDelivery(daemon, sent.messageId, { states: ACTUATED_OR_TERMINAL });
  await appendTo(input.transcript, userTurn(DELIVERED_TEXT));
  const settled = await awaitDelivery(daemon, sent.messageId, { states: TERMINAL_STATES });
  expect(settled.state).toBe("confirmed");
}

describe("reading a run", () => {
  test(
    "by episode answers for that run after the name is reused: an exited run without a Done, a running one, and unknowns",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: QUIET, storage: "sqlite-file" });
      await declareAndStart(daemon, { seat: SEAT, workDir });
      const first = await resultOf(daemon, { seat: SEAT });
      expect(first).toMatchObject({ state: "running", seat: SEAT });
      await stopSeat(daemon, SEAT);
      expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({
        state: "exited",
        episode: first.episode,
        end: { reason: "killed" },
      });

      unwrap(await daemon.host.start({ seat: SEAT }));
      const second = await resultOf(daemon, { seat: SEAT });
      expect(second.episode).not.toBe(first.episode);
      expect(await resultOf(daemon, { seat: SEAT, episode: first.episode })).toMatchObject({
        state: "exited",
      });
      expect(await resultOf(daemon, { seat: SEAT, episode: second.episode })).toMatchObject({
        state: "running",
      });
      expect(await resultOf(daemon, { seat: "never-declared" })).toMatchObject({ state: "unknown" });
      expect(await resultOf(daemon, { seat: SEAT, episode: "seat_999999" })).toMatchObject({
        state: "unknown",
      });
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "of a seat idle for an hour is still running: nothing closes a seat but its own Done",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: QUIET });
      await declareAndStart(daemon, { seat: SEAT, workDir });
      for (let slice = 0; slice < IDLE_SLICES; slice += 1) {
        daemon.root.clock.advance(IDLE_SLICE_MS);
        await Bun.sleep(1);
        expect(await isSeatAlive(daemon, SEAT)).toBe(true);
      }
      expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({ state: "running" });
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

/** A seat whose messages are confirmed from its pinned session's transcript, and a connection with its token. */
async function startConfirmingSeat(): Promise<{ daemon: FleetDaemon; transcript: string; token: string }> {
  const scene = await world.newScene();
  const daemon = await world.boot(scene.home, {
    scriptFor: scriptOf(DELIVERY_SCRIPT),
    transcriptHomeDir: scene.transcriptHome,
    storage: "sqlite-file",
  });
  const token = await declareAndStart(daemon, { seat: SEAT, workDir: scene.workDir });
  const sessionId = pinnedSessionOf(lastSpecOf(daemon.recording, SEAT));
  const transcript = claudeTranscriptPath({
    transcriptHome: scene.transcriptHome,
    workDir: scene.workDir,
    sessionId,
  });
  await Bun.write(transcript, userTurn("an earlier note"));
  return { daemon, transcript, token };
}

test(
  "a Done bound to work is accepted only for the run's current work, and a follow-up accepted first wins",
  async () => {
    const { daemon, transcript, token } = await startConfirmingSeat();
    const asSeat = await seatClientOf(world, { daemon, token });
    await deliverWork(daemon, { workId: "task-1", transcript });
    expect(refusalOf(await asSeat.done({ result: "stale", workId: "task-0" })).reason).toStartWith(
      "work-mismatch:",
    );
    expect(refusalOf(await asSeat.done({ result: "unnamed" })).reason).toStartWith("work-mismatch:");

    // A follow-up the daemon accepted first moves the work on; a Done for the earlier work cannot close over it.
    unwrap(await daemon.host.sendMessage({ seat: SEAT, text: "and one more", workId: "task-2" }));
    expect(refusalOf(await asSeat.done({ result: "done with 1", workId: "task-1" })).error).toBe(
      "BACKEND_DENIED",
    );
    expect(await isSeatAlive(daemon, SEAT)).toBe(true);
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({ state: "running", workId: "task-2" });
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "a Done bound to work takes a typed message that carried the same work as the work in hand, before its arrival is confirmed",
  async () => {
    const { daemon, token } = await startConfirmingSeat();
    const asSeat = await seatClientOf(world, { daemon, token });
    const sent = unwrap(
      await daemon.host.sendMessage({ seat: SEAT, text: "hello builder", workId: "task-1" }),
    );
    expect((await awaitDelivery(daemon, sent.messageId, { states: ACTUATED_OR_TERMINAL })).state).toBe(
      "actuated",
    );
    expect(refusalOf(await asSeat.done({ result: "unnamed" })).reason).toStartWith("work-mismatch:");
    const receipt = unwrap(await asSeat.done({ result: "task 1 is done", workId: "task-1" }));
    expect(receipt).toMatchObject({ workId: "task-1", isRepeated: false });
    expect(unwrap(await daemon.host.deliveryStatus(sent.messageId)).state).toBe("actuated");
    asSeat.close();
    await awaitSeatGone(daemon, SEAT, { what: "the seat ended by its own Done" });
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "a Done bound to work echoes and stores its work id, and a follow-up after it is refused to its sender",
  async () => {
    const { daemon, transcript, token } = await startConfirmingSeat();
    const asSeat = await seatClientOf(world, { daemon, token });
    await deliverWork(daemon, { workId: "task-1", transcript });
    const receipt = unwrap(await asSeat.done({ result: "task 1 is done", workId: "task-1" }));
    expect(receipt).toMatchObject({ seat: SEAT, workId: "task-1", isRepeated: false });

    const late = refusalOf(await daemon.host.sendMessage({ seat: SEAT, text: "too late", workId: "task-2" }));
    expect(late.error).toBe("BACKEND_DENIED");
    expect(late.reason).toStartWith("seat-closing:");
    expect(refusalOf(await daemon.host.sendMessage({ seat: SEAT, text: "too late" })).reason).toStartWith(
      "seat-closing:",
    );

    asSeat.close();
    await awaitSeatGone(daemon, SEAT, { what: "the seat ended by its own Done" });
    expect(await resultOf(daemon, { seat: SEAT, episode: receipt.episode })).toMatchObject({
      state: "done",
      result: "task 1 is done",
      workId: "task-1",
    });
  },
  SLOW_TEST_TIMEOUT_MS,
);
