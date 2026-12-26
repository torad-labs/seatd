import { expect, test } from "bun:test";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import { createMessagingService } from "#features/messaging/messaging.service.ts";
import { createTranscriptEdgeMemory } from "#features/messaging/messaging-edges.memory.ts";
import { unknownMessageFailure } from "#features/messaging/messaging-verbs.handler.ts";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import type { PipeAsk } from "#features/seats/seat-pipe-input.types.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ExtensionWaits } from "#server/verb-extension.port.ts";
import { createMessageWithdrawal } from "../extensions/message-withdrawal/message-withdrawal.service.ts";
import { enqueue } from "./_messaging-channel-world.ts";
import {
  CALLER_PID,
  HOLDING,
  RESTART,
  registeredWith,
  restartedOver,
  SEAT,
  settle,
  started,
} from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld } from "./_seat-world.ts";
import { launcherWaitOf, submitPipeTurn } from "./pipe-turn-submit.ts";

/*
 * Messages to a pipe seat whose launcher asks its person whether a /clear may end what the program still runs
 * (32-pipe-seats.md section 2.1). The question can stand for hours, and until it is answered the launcher hands every
 * message back. None fails meanwhile or is told as one that may have gone in, and each goes in once the clear ran.
 */

const HOUR_MS = 3_600_000;
const HOURS = 5;
const WORDS = "The build is green";
const HANDED_BACK = "a /clear typed in the session runs first";
const NEXT_PID = 7300;
const OLD = { childId: "child-old" };
const FRESH = { childId: "child-fresh" };

interface Daemon {
  readonly world: SeatWorld;
  readonly messaging: ReturnType<typeof createMessagingService>;
  /** The seat's launcher asks, from the program that ran while the question stood unless told another. */
  asks(sent?: Partial<PipeAsk>): ReturnType<SeatWorld["seats"]["pipes"]["inputs"]["take"]>;
}

/** The daemon's messaging over the seats of `world`, and over an outbox the daemon before it may have written. */
function daemonOver(world: SeatWorld, token: string, repository: DeliveryRepository): Daemon {
  const { seats, clock, seatInput } = world;
  const { inputs } = seats.pipes;
  const harnessOf = (): HarnessProfile => builtInProfileOf("claude");
  const messaging = createMessagingService({
    clock,
    seatInput,
    channels: undefined,
    repository,
    ids: { uuid: (): string => crypto.randomUUID(), token: (): string => "unused" },
    transcripts: createTranscriptEdgeMemory(),
    maxClaimKeys: 10,
    submit: {
      submit: (
        recipient: SeatName,
        text: string,
        sent?: { readonly session: EpisodeId | undefined },
      ): ReturnType<typeof submitPipeTurn> =>
        submitPipeTurn({ inputs, harnessOf }, recipient, { text, session: sent?.session }),
      sessionOf: (): EpisodeId | undefined => inputs.sessionOf(SEAT),
      isShellSeat: () => false,
      isPipeSeat: () => true,
      takesPipeTurns: () => true,
      launcherWait: (recipient: SeatName, session: EpisodeId | undefined) =>
        launcherWaitOf(inputs, recipient, session),
      liveRun: (seat: SeatName): EpisodeId | undefined => seats.liveRun(seat),
    },
  });
  return {
    world,
    messaging,
    asks: (sent?: Partial<PipeAsk>) =>
      inputs.take(SEAT, { token, written: undefined, ...OLD, replacement: 0, ...sent }),
  };
}

interface Rig extends Daemon {
  readonly repository: DeliveryRepository;
  readonly seat: Awaited<ReturnType<typeof started>>;
  readonly messageId: string;
}

/** A pipe seat whose launcher's question stands, and a message sent to it. */
async function onQuestion(): Promise<Rig> {
  const world = createSeatWorld({ isCapping: true, holding: HOLDING });
  const seat = await started(world);
  const repository = createDeliveryRepositoryMemory();
  const daemon = daemonOver(world, seat.plan.token, repository);
  const messageId = enqueue(daemon.messaging, { recipient: SEAT, text: WORDS, verbatim: true });
  return { ...daemon, repository, seat, messageId };
}

/** One look at the outbox: the launcher asks, and is handed the message. */
async function handed(
  daemon: Daemon,
  sent?: Partial<PipeAsk>,
): Promise<{ readonly id: string; readonly line: string; readonly looking: Promise<void> }> {
  const asking = daemon.asks(sent);
  const looking = daemon.messaging.pump();
  const taken = await asking;
  if (!taken.ok || taken.value === undefined) {
    throw new Error("the launcher was handed no line");
  }
  return { ...taken.value, looking };
}

async function handsBack(daemon: Daemon, unwritten: string): Promise<void> {
  await daemon.asks({ unwritten, unwrittenReason: HANDED_BACK });
}

/** The message goes in to the program that asks as `sent`, and the launcher says so. */
async function goesIn(daemon: Daemon, sent?: Partial<PipeAsk>): Promise<string> {
  const { id, line, looking } = await handed(daemon, sent);
  const acking = daemon.asks({ ...sent, written: id });
  await looking;
  daemon.world.clock.advance(PIPE_HOLD_MS);
  await acking;
  return line;
}

function stateOf({ messaging }: Daemon, messageId: string): string | undefined {
  return messaging.deliveryStatus(messageId)?.state;
}

function never<Value>(): Promise<Value> {
  return new Promise<Value>(() => undefined);
}

/** `withdrawMessage`, asked by the host, whose wait nothing ends. */
function withdraws({ messaging, world }: Daemon, messageId: string): Promise<unknown> {
  const extension = createMessageWithdrawal({
    features: { messaging, seats: world.seats },
    unknownMessage: unknownMessageFailure,
  });
  const call = extension.verbs.get("withdrawMessage")?.parse({ messageId });
  if (call?.ok !== true || !("wait" in call.value)) {
    throw new Error("the daemon does not serve withdrawMessage");
  }
  const waits: ExtensionWaits = { ended: never, seat: never, screen: never };
  return call.value.wait({ kind: "host" }, waits);
}

test("a message handed back for hours waits all that time, and goes to the conversation after the clear", async () => {
  const rig = await onQuestion();
  const { world, seat, messageId, messaging } = rig;
  for (let hour = 0; hour < HOURS; hour += 1) {
    const { id, looking } = await handed(rig);
    await handsBack(rig, id);
    await looking;
    const row = messaging.deliveryStatus(messageId);
    expect(row).toMatchObject({ state: "queued", attempts: 0, failureReason: undefined });
    expect(row && messaging.waitReasonOf(row)).toBe("launcher-busy");
    world.clock.advance(HOUR_MS);
  }
  const { pipes } = world.seats;
  const report = { token: seat.plan.token, replacement: 1 };
  pipes.report(SEAT, { ...report, event: { kind: "replacing" } });
  world.pids.run(NEXT_PID);
  pipes.report(SEAT, { ...report, event: { kind: "replaced", pid: NEXT_PID, conversationSince: 1 } });
  expect(await goesIn(rig, { ...FRESH, replacement: 1 })).toContain(WORDS);
  expect(stateOf(rig, messageId)).toBe("actuated");
});

test("a message withdrawn while the launcher holds it is taken back once handed back, and never offered again", async () => {
  const rig = await onQuestion();
  const { messageId } = rig;
  const { id, looking } = await handed(rig);
  let isAnswered = false;
  const withdrawal = withdraws(rig, messageId).finally(() => {
    isAnswered = true;
  });
  await settle();
  expect(isAnswered).toBe(false);
  await handsBack(rig, id);
  await looking;
  expect(await withdrawal).toEqual({ ok: true, value: { messageId, withdrawn: true } });
  const asking = rig.asks();
  await rig.messaging.pump();
  rig.world.clock.advance(PIPE_HOLD_MS);
  expect(await asking).toEqual({ ok: true, value: undefined });
  expect(stateOf(rig, messageId)).toBe("failed");
});

test("a message withdrawn while the launcher holds it, and written then, was sent", async () => {
  const rig = await onQuestion();
  const { id, looking } = await handed(rig);
  const withdrawal = withdraws(rig, rig.messageId);
  const acking = rig.asks({ written: id });
  await looking;
  expect(await withdrawal).toMatchObject({
    ok: false,
    error: { reason: expect.stringContaining("was sent already") },
  });
  rig.world.clock.advance(PIPE_HOLD_MS);
  await acking;
});

test("a message handed back as seatd stops goes in under the next one", async () => {
  const rig = await onQuestion();
  const { world, seat, messageId, repository } = rig;
  const { id, looking } = await handed(rig);
  world.seats.endWaits();
  await handsBack(rig, id);
  await looking;
  expect(stateOf(rig, messageId)).toBe("queued");

  const restarted = await restartedOver(world, RESTART, [seat.scope]);
  const carried = { replacement: 0, conversationSince: 0 };
  const { next } = await registeredWith(restarted, { ...seat, pid: CALLER_PID }, carried);
  const daemon = daemonOver(next, seat.plan.token, repository);
  const again = await handed(daemon);
  await handsBack(daemon, again.id);
  await again.looking;
  expect(stateOf(daemon, messageId)).toBe("queued");
  expect(await goesIn(daemon)).toContain(WORDS);
  expect(stateOf(daemon, messageId)).toBe("actuated");
});

test("a message handed back to a seat that is then stopped fails, and is not told as one that may have gone in", async () => {
  const rig = await onQuestion();
  const { world, seat, messageId, messaging } = rig;
  const { id, looking } = await handed(rig);
  await handsBack(rig, id);
  await looking;
  await world.seats.kill(SEAT);
  const event = { kind: "exited", exit: { code: undefined, signal: "SIGKILL" } } as const;
  world.seats.pipes.report(SEAT, { token: seat.plan.token, event });
  await settle();
  await messaging.pump();
  expect(messaging.deliveryStatus(messageId)).toMatchObject({
    state: "failed",
    attempts: 0,
    failureReason: expect.stringContaining("the seat runs no process"),
  });
});
