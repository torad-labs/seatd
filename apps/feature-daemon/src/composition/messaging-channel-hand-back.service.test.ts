import { expect, test } from "bun:test";
import type { FleetTask } from "@seatd/protocol/fleet";
import { INPUT_WAIT_WINDOW_MS, stampMessage } from "#features/messaging/delivery.policy.ts";
import type { MessageChannelOutcome } from "#features/messaging/message-channel.port.ts";
import { sizeRefusalOf } from "#features/messaging/messaging-verbs.handler.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { dispatch, withReceipt } from "../extensions/fleet/fleet-dispatch.service.ts";
import { createFleetObserver } from "../extensions/fleet/fleet-observer.service.ts";
import { enqueue, world } from "./_messaging-channel-world.ts";
import { createMessagingWorld } from "./server-world/_messaging-world.ts";

/*
 * A pipe seat whose launcher hands a message back (`seat-pipe-input.service.ts`) runs on and takes it once what it
 * waits for is through, as a /clear typed before it waits on the running turn. The message waits for another
 * attempt, in order, for as long as the seat keeps handing it back, however long the turn runs: a message a sender
 * fired and forgot, as a worker's report to its lead, is then not lost to the hold window a refusal gets. A launcher
 * that asks for nothing is given the longer wait a person's turn gets, and either way the message says what it waits for.
 */

/** Longer than the hold window a plain refusal gets, so each round would have given the message up. */
const PAST_THE_WINDOW_MS = 20_001;
const ROUNDS = 3;
const LATE_NATIVE_RECEIPT_MS = 180_001;

/** What `deliveryStatus` says the message waits for. */
function waitsFor(messaging: ReturnType<typeof world>["messaging"], id: string): string | undefined {
  const row = messaging.deliveryStatus(id);
  if (row === undefined) {
    throw new Error("the outbox lost the message");
  }
  return messaging.waitReasonOf(row);
}

test("a silent launcher's queue survives the old input window and stays withdrawable", async () => {
  const options: { prepareRefusal?: NonNullable<Parameters<typeof world>[0]>["prepareRefusal"] } = {
    prepareRefusal: { kind: "waits", wait: "launcher-not-asking", reason: "the launcher asks for no input" },
  };
  const rig = world(options);
  const [taken, lost] = [rig.send("taken once it asks again"), rig.send("never taken")];
  await rig.messaging.pump();
  rig.advance(INPUT_WAIT_WINDOW_MS + 1);
  await rig.messaging.pump();
  expect(waitsFor(rig.messaging, taken)).toBe("launcher-not-asking");
  const silent = options.prepareRefusal;
  options.prepareRefusal = undefined;
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(taken)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(lost)?.state).toBe("confirmed");

  options.prepareRefusal = silent;
  const never = rig.send("sent to a launcher that stopped for good");
  await rig.messaging.pump();
  rig.advance(INPUT_WAIT_WINDOW_MS - 1);
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(never)?.state).toBe("queued");
  rig.advance(1);
  await rig.messaging.pump();
  expect(waitsFor(rig.messaging, never)).toBe("launcher-not-asking");
  expect(rig.messaging.withdraw(never, "sender")).toBe(true);
  options.prepareRefusal = undefined;
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(never)?.failureReason).toContain("withdrawn");
});

test("the time a message waited for a busy launcher is not counted by a refusal after it", async () => {
  const options: { prepareRefusal?: NonNullable<Parameters<typeof world>[0]>["prepareRefusal"] } = {
    prepareRefusal: { kind: "refused", reason: "no record yet", retryable: true },
  };
  const rig = world(options);
  const id = rig.send("sent while the launcher changes its program");
  await rig.messaging.pump();
  options.prepareRefusal = { kind: "waits", wait: "launcher-busy", reason: "being replaced" };
  await rig.messaging.pump();
  rig.advance(PAST_THE_WINDOW_MS);
  options.prepareRefusal = { kind: "refused", reason: "no record yet", retryable: true };
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(id)?.state).toBe("actuating");
  expect(waitsFor(rig.messaging, id)).toBeUndefined();
  rig.advance(PAST_THE_WINDOW_MS);
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(id)).toMatchObject({ state: "failed", failureReason: "no record yet" });
});

test("a message held only by pacing no longer says it waits for a launcher, and that wait counts anew", async () => {
  const silent = {
    kind: "waits",
    wait: "launcher-not-asking",
    reason: "the launcher asks for no input",
  } as const;
  const options: { prepareRefusal: typeof silent; isPaced: boolean } = {
    prepareRefusal: silent,
    isPaced: false,
  };
  const rig = world(options);
  const id = rig.send("paced once its launcher asked again");
  await rig.messaging.pump();
  expect(waitsFor(rig.messaging, id)).toBe("launcher-not-asking");
  options.isPaced = true;
  await rig.messaging.pump();
  expect(waitsFor(rig.messaging, id)).toBeUndefined();
  rig.advance(INPUT_WAIT_WINDOW_MS);
  options.isPaced = false;
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(id)?.state).toBe("queued");
});

test("a handed-back native brief is not offered again to a replacement under the same name", async () => {
  const registry = await createMessagingWorld(["recipient"]);
  const { liveRun, seatOf } = registry.features.seats;
  const rig = world({
    identity: { liveRun, seatOf },
    isPipe: true,
    outcome: { kind: "waits", wait: "launcher-busy", reason: "clearing" },
  });
  const sent = enqueue(rig.messaging, {
    recipient: rig.seat,
    recipientEpisode: liveRun(rig.seat),
    text: "private brief",
  });
  await rig.messaging.pump();
  expect(waitsFor(rig.messaging, sent)).toBe("launcher-busy");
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
      kind: "waits",
      wait: "launcher-busy",
      reason: "a /clear typed in the session runs first",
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
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("queued");
  expect(waitsFor(rig.messaging, first)).toBe("launcher-busy");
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
