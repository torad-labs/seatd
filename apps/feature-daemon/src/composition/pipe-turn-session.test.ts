import { expect, test } from "bun:test";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import { createMessagingService, type MessagingService } from "#features/messaging/messaging.service.ts";
import { createTranscriptEdgeMemory } from "#features/messaging/messaging-edges.memory.ts";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { enqueue } from "./_messaging-channel-world.ts";
import { HOLDING, nextWorldOver, type Planned, registeredWith, SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, seatNamed, until } from "./_seat-world.ts";
import { createMessagingSubmitBridge } from "./messaging-submit-bridge.ts";
import { createSeatSubmit } from "./seat-bridges.ts";

/*
 * A person's own turn to a pipe seat belongs to the session it was sent to (32-pipe-seats.md): the session the seat's
 * process ran when the daemon took the message, which the same process keeps when its launcher registers it again
 * with the next daemon, whatever either daemon's clock reads. The seat service, its pipe launches and inputs, the
 * messaging service and the submit bridge are the daemon's own, wired as the root wires them; the launcher's asks and
 * the clock are the test's.
 */

const CLAUDE: HarnessProfile = builtInProfileOf("claude");
const RENAMED = seatNamed("desk-reviews");
const LIMITS = { maxAttempts: 3, waitMs: 10, pollMs: 1 };
const HOUR_MS = 3_600_000;
const TICK_MS = 1000;
const HANDOVER_DEADLINE_MS = 5000;
const NEXT_LAUNCH_PID = 7400;
/** How the refusal of a turn that is not the running session's begins, the words both before and after the fix. */
const SENT_TO_ANOTHER = "pipe seat: the turn was sent";

/** The daemon's messaging over the world's seats, writing its rows to `repository`. */
function messagingOver(world: SeatWorld, repository: DeliveryRepository): MessagingService {
  const harnessOf = (): HarnessProfile => CLAUDE;
  const { seats, screens, seatInput, clock } = world;
  const submit = createSeatSubmit({ seats, screens, seatInput, harnessOf, clock, limits: LIMITS });
  return createMessagingService({
    clock,
    seatInput,
    channels: undefined,
    repository,
    ids: { uuid: (): string => crypto.randomUUID(), token: (): string => "unused" },
    transcripts: createTranscriptEdgeMemory(),
    maxClaimKeys: 10,
    submit: createMessagingSubmitBridge({ seats, screens, submit, harnessOf, isDaemonReady: () => true }),
  });
}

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
  const { inputs } = scene.world.seats.pipes;
  const asking = inputs.take(row.seat, { token: row.token, written: undefined });
  const pumping = scene.messaging.pump();
  const first = await Promise.race([asking, pumping.then(() => undefined)]);
  let line: string | undefined;
  if (first?.ok === true && first.value !== undefined) {
    ({ line } = first.value);
    void inputs.take(row.seat, { token: row.token, written: first.value.id }).catch((error: unknown) => {
      reportError(error);
    });
  }
  await pumping;
  scene.world.clock.advance(PIPE_HOLD_MS);
  await asking;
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

/** The next daemon, started as planned over `world`'s disk with its clock at `nextAt`, before any launcher registers. */
interface Restarted {
  readonly next: SeatWorld;
  /** The seat's process, which runs on in its scope across the restart. */
  readonly pid: number;
}

/**
 * The daemon stops as planned and the next starts over its disk with its clock at `nextAt`, the seat's process
 * running on in its scope; its launcher has not registered it with the next daemon yet.
 */
async function restartedAt(world: SeatWorld, seat: Planned, nextAt: number): Promise<Restarted> {
  const pid = world.seats.summary(seat.plan.seat)?.pid ?? 0;
  await world.seats.drain({ deadlineMs: HANDOVER_DEADLINE_MS });
  const next = nextWorldOver(world);
  next.clock.advance(nextAt - next.clock.now());
  next.scopes.seedSurvivor(seat.scope);
  await next.seats.takeOver();
  return { next, pid };
}

/** `restartedAt`, and then the seat's launcher registers its process with the next daemon again. */
async function registeredAgainAt(world: SeatWorld, seat: Planned, nextAt: number): Promise<SeatWorld> {
  const { next, pid } = await restartedAt(world, seat, nextAt);
  await registeredWith(next, { ...seat, pid });
  return next;
}

test("a turn sent in the very millisecond its session started is that session's, and its launcher takes it", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(world);
  const messaging = messagingOver(world, createDeliveryRepositoryMemory());
  const turn = await turnTo({ world, messaging }, { seat: SEAT, token: seat.plan.token, words: "same tick" });
  expect(turn).toMatchObject({ state: "actuated", failureReason: undefined });
  expect(turn.line).toContain("same tick");
});

test("a renamed seat registered again with a daemon whose clock reads earlier than its start takes a turn sent to it", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  world.clock.advance(HOUR_MS);
  const seat = await started(world);
  const renamed = world.seats.rename(SEAT, RENAMED);
  expect(renamed.ok).toBe(true);
  // The next daemon's clock reads before the process began, as two test daemons' clocks each start at their own
  // zero, or as a wall clock stepped back: the store dates the process by the first daemon's reading.
  const next = await registeredAgainAt(world, seat, world.clock.now() - HOUR_MS);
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

test("a turn taken before a restart reaches the same session once its launcher registers it with the next daemon", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(world);
  const repository = createDeliveryRepositoryMemory();
  world.clock.advance(TICK_MS);
  const id = enqueue(messagingOver(world, repository), { recipient: SEAT, text: "across", verbatim: true });
  const next = await registeredAgainAt(world, seat, world.clock.now() + HOUR_MS);
  const messaging = messagingOver(next, repository);
  const turn = await driven({ world: next, messaging }, { id, seat: SEAT, token: seat.plan.token });
  expect(turn).toMatchObject({ state: "actuated", failureReason: undefined });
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
  const { next, pid } = await restartedAt(world, seat, world.clock.now() + HOUR_MS);
  const messaging = messagingOver(next, createDeliveryRepositoryMemory());
  const id = enqueue(messaging, {
    recipient: SEAT,
    recipientEpisode: seat.spawned.episode,
    text: "pinned in the gap",
    verbatim: true,
  });
  await messaging.pump();
  expect(messaging.deliveryStatus(id)?.state).toBe("queued");
  await registeredWith(next, { ...seat, pid });
  const turn = await driven({ world: next, messaging }, { id, seat: SEAT, token: seat.plan.token });
  expect(turn).toMatchObject({ state: "actuated", failureReason: undefined });
  expect(turn.line).toContain("pinned in the gap");
});

test("a turn sent while the next daemon waits for the seat's launcher reaches that session once it registers", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(world);
  const { next, pid } = await restartedAt(world, seat, world.clock.now() + HOUR_MS);
  const messaging = messagingOver(next, createDeliveryRepositoryMemory());
  const id = enqueue(messaging, { recipient: SEAT, text: "sent in the gap", verbatim: true });
  await registeredWith(next, { ...seat, pid });
  const turn = await driven({ world: next, messaging }, { id, seat: SEAT, token: seat.plan.token });
  expect(turn).toMatchObject({ state: "actuated", failureReason: undefined });
  expect(turn.line).toContain("sent in the gap");
});

test("a turn not pinned to a session, driven while no launcher has registered the seat, ends with the seat gone", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(world);
  const { next } = await restartedAt(world, seat, world.clock.now() + HOUR_MS);
  const messaging = messagingOver(next, createDeliveryRepositoryMemory());
  const id = enqueue(messaging, { recipient: SEAT, text: "nobody to take it", verbatim: true });
  await messaging.pump();
  expect(messaging.deliveryStatus(id)).toMatchObject({ state: "failed", failureReason: "seat gone" });
});

test("a turn pinned to a session is that session's, even while the next daemon cannot yet tell which seat it names", async () => {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(world);
  expect(world.seats.rename(SEAT, RENAMED).ok).toBe(true);
  const { episode } = seat.spawned;
  if (episode === undefined) {
    throw new Error("the pipe seat opened no episode");
  }
  const { next } = await restartedAt(world, seat, world.clock.now() + HOUR_MS);
  const messaging = messagingOver(next, createDeliveryRepositoryMemory());
  const address = seatNamed(formatSeatId(episode));
  const recipient = next.seats.seatOf(address);
  const id = enqueue(messaging, { recipient, recipientEpisode: episode, text: "pinned", verbatim: true });
  expect(messaging.deliveryStatus(id)?.recipientSession).toBe(episode);
});
