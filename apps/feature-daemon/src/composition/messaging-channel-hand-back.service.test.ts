import { expect, test } from "bun:test";
import type { FleetTask } from "@seatd/protocol/fleet";
import { stampMessage } from "#features/messaging/delivery.policy.ts";
import type { MessageChannelOutcome } from "#features/messaging/message-channel.port.ts";
import { sizeRefusalOf } from "#features/messaging/messaging-verbs.handler.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { dispatch, withReceipt } from "../extensions/fleet/fleet-dispatch.service.ts";
import { createFleetObserver } from "../extensions/fleet/fleet-observer.service.ts";
import { enqueue, world } from "./_messaging-channel-world.ts";
import { createMessagingWorld } from "./server-world/_messaging-world.ts";

/*
 * A pipe seat whose launcher hands a message back (`seat-pipe-input.service.ts`) runs on and takes it once what it
 * waits for is through, as a /clear typed before it waits on the running turn. The message is held for another
 * attempt, in order, for as long as the seat keeps handing it back, however long the turn runs: a message a sender
 * fired and forgot, as a worker's report to its lead, is then not lost to the hold window a refusal gets.
 */

/** Longer than the hold window a plain refusal gets, so each round would have given the message up. */
const PAST_THE_WINDOW_MS = 20_001;
const ROUNDS = 3;
const LATE_NATIVE_RECEIPT_MS = 180_001;

test("a handed-back native brief is not offered again to a replacement under the same name", async () => {
  const registry = await createMessagingWorld(["recipient"]);
  const { liveRun, seatOf } = registry.features.seats;
  const rig = world({
    identity: { liveRun, seatOf },
    isPipe: true,
    outcome: { kind: "refused", reason: "clearing", retryable: true, isHandedBack: true },
  });
  const sent = enqueue(rig.messaging, {
    recipient: rig.seat,
    recipientEpisode: liveRun(rig.seat),
    text: "private brief",
  });
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(sent)?.heldAt).toBeDefined();
  await registry.features.seats.kill(rig.seat);
  await registry.seat(rig.seat);
  const replacement = world({ repository: rig.repository, identity: { liveRun, seatOf }, isPipe: true });
  await replacement.messaging.pump();
  expect(replacement.messaging.deliveryStatus(sent)).toMatchObject({
    state: "failed",
    failureReason: "seat gone",
  });
  expect(replacement.channelMessages).toEqual([]);
});

test("a message its recipient keeps handing back, its session clearing, is held in order past the retry window and goes once taken", async () => {
  const options: { outcome?: MessageChannelOutcome | undefined; maxOutstanding: number } = {
    outcome: {
      kind: "refused",
      reason: "a /clear typed in the session runs first",
      retryable: true,
      isHandedBack: true,
    },
    maxOutstanding: 1,
  };
  const rig = world(options);
  const first = rig.send("a worker's report, sent while its lead clears");
  const second = rig.send("a later note that must not overtake it");
  await rig.messaging.pump();
  for (let round = 0; round < ROUNDS; round += 1) {
    rig.advance(PAST_THE_WINDOW_MS);
    await rig.messaging.pump();
  }
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("actuating");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("queued");
  options.outcome = undefined;
  await rig.messaging.pump();
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("confirmed");
  expect(rig.terminal.turns).toEqual([]);
});

function taskOf(id: string, seat: string, seatId: string, now: number): FleetTask {
  return {
    id,
    seat,
    seatId,
    attempt: 1,
    state: "assigned",
    goal: "build",
    criteria: "test",
    dependsOn: [],
    createdAt: now,
    updatedAt: now,
    workingMs: 0,
    blockedMs: 0,
    corrections: 0,
  };
}

test("one late receipt reconciles on show and another on repeated dispatch; neither resends", async () => {
  const registry = await createMessagingWorld(["recipient"]);
  const { liveRun, seatOf } = registry.features.seats;
  const rig = world({ identity: { liveRun, seatOf }, outcome: { kind: "sent" } });
  const episode = liveRun(rig.seat);
  if (episode === undefined) {
    throw new Error("missing recipient");
  }
  const now = (): number => registry.clock.now();
  const deps = {
    features: { messaging: rig.messaging },
    observer: createFleetObserver("epoch", { now, ledger: () => undefined }),
    outbox: { stampMessage, sizeRefusalOf, find: rig.repository.findManaged },
    now,
  };
  const request = (id: string): Parameters<typeof dispatch>[1] => ({
    task: taskOf(id, rig.seat, formatSeatId(episode), now()),
    caller: { kind: "host" },
    owner: rig.seat,
    text: "check the build",
  });
  const shown = request("build");
  const retried = request("test");
  const send = (call: ReturnType<typeof request>): string => {
    const sent = dispatch(deps, call);
    if (!sent.ok || sent.value.messageId === undefined) {
      throw new Error("missing dispatch");
    }
    return sent.value.messageId;
  };
  const ids = [send(shown), send(retried)] as const;
  await rig.messaging.pump();
  rig.advance(LATE_NATIVE_RECEIPT_MS);
  await rig.messaging.pump();
  for (const id of ids) {
    expect(rig.repository.get(id)?.state, id).toBe("unverifiable");
    rig.terminal.transcript.recordReceipt(rig.seat, id);
  }
  expect(withReceipt(deps, shown.task)).toMatchObject({ messageId: ids[0], deliveryState: "confirmed" });
  expect(rig.repository.get(ids[1])?.state).toBe("unverifiable");
  const replay = dispatch(deps, retried);
  if (!replay.ok) {
    throw new Error(replay.error);
  }
  expect(replay.value).toMatchObject({ messageId: ids[1], deliveryState: "confirmed" });
  expect(rig.channelMessages).toEqual([
    "host: [fleet build#1] check the build",
    "host: [fleet test#1] check the build",
  ]);
});
