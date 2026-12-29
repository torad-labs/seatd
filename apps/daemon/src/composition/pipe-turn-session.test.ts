import { expect, test } from "bun:test";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import type { MessagingService } from "#features/messaging/messaging.service.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { enqueue, messagingOver, pumpedWithLauncher } from "./_messaging-channel-world.ts";
import {
  CALLER_PID,
  HOLDING,
  type Planned,
  registeredWith,
  restartedOver,
  SEAT,
  started,
} from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, until } from "./_seat-world.ts";

/*
 * A person's own turn to a pipe seat belongs to the session it was sent to: the session the seat's process ran when
 * the daemon took the message, which the same process keeps when its launcher registers it again with the next daemon,
 * whatever either daemon's clock reads. The seat service, its pipe launches and inputs, the messaging service and the
 * submit bridge are the daemon's own, wired as the root wires them; the launcher's asks and the clock are the test's.
 */

const RENAMED = seatNamed("desk-reviews");
const HOUR_MS = 3_600_000;
const NEXT_LAUNCH_PID = 7400;
/** How the refusal of a turn that is not the running session's begins. */
const SENT_TO_ANOTHER = "pipe seat: the turn was sent";

interface Turn {
  readonly state: string | undefined;
  readonly failureReason: string | undefined;
  /** The line the seat's launcher was handed, if it was handed one. */
  readonly line: string | undefined;
}

/**
 * The row's turn, driven while the seat's launcher asks under `token`: the launcher writes the line it is handed and
 * says so on its next ask. Answers the row as messaging left it.
 */
async function driven(
  scene: { readonly world: SeatWorld; readonly messaging: MessagingService },
  row: { readonly id: string; readonly seat: SeatName; readonly token: string },
): Promise<Turn> {
  const { seats, clock } = scene.world;
  const line = await pumpedWithLauncher(
    { inputs: seats.pipes.inputs, clock, messaging: scene.messaging },
    row,
  );
  const status = scene.messaging.deliveryStatus(row.id);
  return { state: status?.state, failureReason: status?.failureReason, line };
}

/** The turn sent to `seat` now, driven at once. */
async function turnTo(
  scene: { readonly world: SeatWorld; readonly messaging: MessagingService },
  seat: { readonly seat: SeatName; readonly token: string; readonly words: string },
): Promise<Turn> {
  const id = enqueue(scene.messaging, { recipient: seat.seat, text: seat.words, verbatim: true });
  return await driven(scene, { id, ...seat });
}

/**
 * The daemon stops as planned and the next starts over its disk `downMs` after, the seat's process running on in its
 * scope; its launcher has not registered it with the next daemon yet.
 */
function restartedAfter(world: SeatWorld, seat: Planned, downMs: number): Promise<SeatWorld> {
  return restartedOver(world, { ranMs: 0, downMs }, [seat.scope]);
}

test("session identity survives rename and clock rollback from the first turn at launch through re-registration", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  world.clock.advance(HOUR_MS);
  const seat = await started(world);
  const first = messagingOver(world, createDeliveryRepositoryMemory());
  const original = await turnTo(
    { world, messaging: first },
    { seat: SEAT, token: seat.plan.token, words: "same tick" },
  );
  expect(original).toMatchObject({ state: "actuated", failureReason: undefined });
  expect(original.line).toContain("same tick");
  const renamed = world.seats.rename(SEAT, RENAMED);
  expect(renamed.ok).toBe(true);
  // The next daemon's clock reads before the process began, as two test daemons' clocks each start at their own
  // zero, or as a wall clock stepped back: the store dates the process by the first daemon's reading.
  const next = await restartedAfter(world, seat, -HOUR_MS);
  await registeredWith(next, { ...seat, pid: CALLER_PID });
  const messaging = messagingOver(next, createDeliveryRepositoryMemory());
  const recipient = next.seats.seatOf(RENAMED);
  expect(recipient).toBe(SEAT);
  const turn = await turnTo(
    { world: next, messaging },
    { seat: recipient, token: seat.plan.token, words: "after the restart" },
  );
  expect(turn).toMatchObject({ state: "actuated", failureReason: undefined });
  expect(turn.line).toContain("after the restart");
});

test("a turn sent to the seat's earlier session never reaches the session that took its name", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const first = await started(world);
  const repository = createDeliveryRepositoryMemory();
  const messaging = messagingOver(world, repository);
  const id = enqueue(messaging, { recipient: SEAT, text: "for the first", verbatim: true });
  world.seats.pipes.report(SEAT, {
    token: first.plan.token,
    event: { kind: "exited", exit: { code: 0, signal: undefined } },
  });
  await until(() => world.seats.summary(SEAT) === undefined);
  world.clock.advance(HOUR_MS);
  const later = await started(world, { pid: NEXT_LAUNCH_PID });
  const turn = await driven({ world, messaging }, { id, seat: SEAT, token: later.plan.token });
  expect(turn.line).toBeUndefined();
  expect(turn.state).toBe("failed");
  expect(turn.failureReason).toContain(SENT_TO_ANOTHER);
});

test("a turn pinned to a session while the next daemon waits for its launcher reaches it once the launcher registers", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(world);
  const next = await restartedAfter(world, seat, HOUR_MS);
  const messaging = messagingOver(next, createDeliveryRepositoryMemory());
  const id = enqueue(messaging, {
    recipient: SEAT,
    recipientEpisode: seat.spawned.episode,
    text: "pinned in the gap",
    verbatim: true,
  });
  await messaging.pump();
  expect(messaging.deliveryStatus(id)?.state).toBe("queued");
  await registeredWith(next, { ...seat, pid: CALLER_PID });
  const turn = await driven({ world: next, messaging }, { id, seat: SEAT, token: seat.plan.token });
  expect(turn).toMatchObject({ state: "actuated", failureReason: undefined });
  expect(turn.line).toContain("pinned in the gap");
});

test("an unpinned turn in the registration gap reaches the session only if pumped after registration", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(world);
  const next = await restartedAfter(world, seat, HOUR_MS);
  const messaging = messagingOver(next, createDeliveryRepositoryMemory());
  const early = enqueue(messaging, { recipient: SEAT, text: "nobody to take it", verbatim: true });
  await messaging.pump();
  expect(messaging.deliveryStatus(early)).toMatchObject({ state: "failed", failureReason: "seat gone" });
  const id = enqueue(messaging, { recipient: SEAT, text: "sent in the gap", verbatim: true });
  await registeredWith(next, { ...seat, pid: CALLER_PID });
  const turn = await driven({ world: next, messaging }, { id, seat: SEAT, token: seat.plan.token });
  expect(turn).toMatchObject({ state: "actuated", failureReason: undefined });
  expect(turn.line).toContain("sent in the gap");
  expect(messaging.deliveryStatus(early)).toMatchObject({ state: "failed", failureReason: "seat gone" });
});

test("a turn pinned to a session is that session's, even while the next daemon cannot yet tell which seat it names", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(world);
  expect(world.seats.rename(SEAT, RENAMED).ok).toBe(true);
  const { episode } = seat.spawned;
  if (episode === undefined) {
    throw new Error("the pipe seat opened no episode");
  }
  const next = await restartedAfter(world, seat, HOUR_MS);
  const messaging = messagingOver(next, createDeliveryRepositoryMemory());
  const address = seatNamed(formatSeatId(episode));
  const recipient = next.seats.seatOf(address);
  const id = enqueue(messaging, { recipient, recipientEpisode: episode, text: "pinned", verbatim: true });
  expect(messaging.deliveryStatus(id)?.recipientSession).toBe(episode);
});
