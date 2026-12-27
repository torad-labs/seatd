import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { createTurnInboxRepositoryMemory } from "#features/messaging/turn-inbox.repository.memory.ts";
import type { StoredTurnMessage } from "#features/messaging/turn-inbox.types.ts";
import { storedAnswerOf } from "#features/messaging/turn-inbox-answers.service.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  builder,
  type Harness,
  harness,
  refusalOf,
  replyOf,
  reviewer,
  settle,
  typedInto,
} from "./_dispatch-world.ts";

/*
 * `resolveSession` and `inboxStatus` through the dispatcher over the server's test world, which builds them as the
 * daemon's root does (35-durable-turn-inbox.md sections 6.4 and 8): a reference resolved from the seat table and the
 * socket paths, never from anything outside seatd, and an item's answers read from the store after its seat ended.
 * The resolver's every row is in `session-resolve.service.test.ts`; this holds the wiring.
 */

const TMUX_SESSION = "c0ffee00-1111-4222-8333-444455556666";
const ADMITTED_AT = Date.parse("2026-11-24T18:02:11.412Z");
/** How long after it was stored the item ended `seat-gone`. */
const ENDED_AFTER_MS = 5000;
const ENDED_AT: number = ADMITTED_AT + ENDED_AFTER_MS;
const BUILDER_SOCKET = "/root/inbox/builder-a.sock";

/** Only builder-a has a socket, as a seat whose profile names no input box has none. */
function socketOf(name: SeatName): typeof BUILDER_SOCKET | undefined {
  if (name === builder) {
    return BUILDER_SOCKET;
  }
  return undefined;
}

function storedFor(seat: SeatName, finalAt: number | undefined): StoredTurnMessage {
  const answers = [storedAnswerOf({ id: "m1", receipt: "accepted", ahead: 0, from: "chat-app" })];
  if (finalAt !== undefined) {
    answers.push(storedAnswerOf({ id: "m1", receipt: "refused", reason: "seat-gone" }));
  }
  return {
    messageId: "7f1c8a52-1f0e-4c7e-9a43-0d2f4b6e8c11",
    seat,
    id: "m1",
    origin: "socket",
    sender: "chat-app",
    text: "Ship it.",
    sent: { text: "Ship it.", attachments: [{ path: "/tmp/photo.png", name: "photo.png" }] },
    textHash: "sha256-of-m1",
    run: 900,
    stage: "waiting",
    answers,
    seam: { kind: "terminal", nowOrder: 0, isInterrupted: false, typedPieces: 0, attempts: 0 },
    admittedAt: ADMITTED_AT,
    updatedAt: ADMITTED_AT,
    finalAt,
  };
}

async function worldWithSeats(): Promise<Harness> {
  const world = harness({ inboxOf: socketOf, turnInbox: createTurnInboxRepositoryMemory() });
  await world.features.spawnSeat("builder-a");
  await world.features.spawnSeat("reviewer-b");
  return world;
}

describe("resolveSession over the daemon's seats", () => {
  test("a socket, run and input mode resolve only while the seat is alive", async () => {
    const world = await worldWithSeats();
    const resolved = replyOf(await world.run("resolveSession", { seat: "builder-a" }));
    expect(resolved).toMatchObject({ seat: "builder-a", name: "builder-a", io: "pty" });
    expect(resolved.inbox).toBe(BUILDER_SOCKET);
    expect(typeof resolved.run).toBe("number");
    expect(replyOf(await world.run("resolveSession", { seat: "reviewer-b" }))).toMatchObject({
      refused: "no-inbox",
      detail: "no-input-box",
      seat: "reviewer-b",
    });

    world.features.processOf(builder).exit({ code: 0, signal: undefined });
    await settle();
    expect(replyOf(await world.run("resolveSession", { seat: "builder-a" }))).toEqual({
      refused: "no-such-seat",
    });
  });

  test("distinguishes a missing reference from a foreign session without typing into either seat", async () => {
    const world = await worldWithSeats();
    expect(refusalOf(await world.run("resolveSession", {}))).toEqual({
      code: "MALFORMED",
      reason: "name a sessionId, a desktopId or a seat",
    });
    expect(replyOf(await world.run("resolveSession", { sessionId: TMUX_SESSION }))).toEqual({
      refused: "session-not-held",
    });
    await settle();
    expect(typedInto(world, builder)).toBe("");
    expect(typedInto(world, reviewer)).toBe("");
  });
});

describe("inboxStatus from the store alone", () => {
  test("a durable id goes from unknown to readable to answers only, even without a live seat", async () => {
    const store = createTurnInboxRepositoryMemory();
    const world = harness({ turnInbox: store });
    const status = async (): Promise<JsonObject> =>
      replyOf(await world.run("inboxStatus", { seat: "builder-a", id: "m1" }));
    expect(await status()).toEqual({ refused: "unknown-id", durable: true });

    store.insert(storedFor(builder, undefined));
    const accepted = { id: "m1", receipt: "accepted", ahead: 0, from: "chat-app" };
    expect(await status()).toEqual({
      seat: "builder-a",
      id: "m1",
      answers: [accepted],
      item: {
        text: "Ship it.",
        attachments: [{ path: "/tmp/photo.png", name: "photo.png" }],
        at: "2026-11-24T18:02:11.412Z",
      },
    });

    store.update(storedFor(builder, ENDED_AT));
    expect(await status()).toEqual({
      seat: "builder-a",
      id: "m1",
      answers: [accepted, { id: "m1", receipt: "refused", reason: "seat-gone" }],
    });
  });
});
