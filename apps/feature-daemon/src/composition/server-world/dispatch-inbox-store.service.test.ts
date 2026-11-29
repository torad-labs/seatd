import { describe, expect, test } from "bun:test";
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
  test("a live seat with a socket answers its socket, its run and how it takes input", async () => {
    const world = await worldWithSeats();
    const resolved = replyOf(await world.run("resolveSession", { seat: "builder-a" }));
    expect(resolved).toMatchObject({ seat: "builder-a", name: "builder-a", io: "pty" });
    expect(resolved.inbox).toBe(BUILDER_SOCKET);
    expect(typeof resolved.run).toBe("number");
  });

  test("a live seat with no socket is refused no-inbox, which still names the seat", async () => {
    const world = await worldWithSeats();
    expect(replyOf(await world.run("resolveSession", { seat: "reviewer-b" }))).toMatchObject({
      refused: "no-inbox",
      detail: "no-input-box",
      seat: "reviewer-b",
    });
  });

  test("a tmux pane's session id is session-not-held, and nothing is typed into any seat", async () => {
    const world = await worldWithSeats();
    expect(replyOf(await world.run("resolveSession", { sessionId: TMUX_SESSION }))).toEqual({
      refused: "session-not-held",
    });
    await settle();
    expect(typedInto(world, builder)).toBe("");
    expect(typedInto(world, reviewer)).toBe("");
  });

  test("a seat that ended reaches nothing: no-such-seat", async () => {
    const world = await worldWithSeats();
    world.features.processOf(builder).exit({ code: 0, signal: undefined });
    await settle();
    expect(replyOf(await world.run("resolveSession", { seat: "builder-a" }))).toEqual({
      refused: "no-such-seat",
    });
  });

  test("a reference with no field is refused before the daemon reads it", async () => {
    const world = await worldWithSeats();
    expect(refusalOf(await world.run("resolveSession", {}))).toEqual({
      code: "MALFORMED",
      reason: "name a sessionId, a desktopId or a seat",
    });
  });
});

describe("inboxStatus from the store alone", () => {
  test("an item whose seat ended answers its stored answers, and no words once it is over", async () => {
    const store = createTurnInboxRepositoryMemory();
    store.insert(storedFor(builder, ENDED_AT));
    const world = harness({ turnInbox: store });
    expect(replyOf(await world.run("inboxStatus", { seat: "builder-a", id: "m1" }))).toEqual({
      seat: "builder-a",
      id: "m1",
      answers: [
        { id: "m1", receipt: "accepted", ahead: 0, from: "chat-app" },
        { id: "m1", receipt: "refused", reason: "seat-gone" },
      ],
    });
  });

  test("an item that is not over answers with the item: his words, his files and when it was stored", async () => {
    const store = createTurnInboxRepositoryMemory();
    store.insert(storedFor(builder, undefined));
    const world = harness({ turnInbox: store });
    expect(replyOf(await world.run("inboxStatus", { seat: "builder-a", id: "m1" }))).toMatchObject({
      item: {
        text: "Ship it.",
        attachments: [{ path: "/tmp/photo.png", name: "photo.png" }],
        at: "2026-11-24T18:02:11.412Z",
      },
    });
  });

  test("an id the store does not hold is refused unknown-id, durable", async () => {
    const world = harness({ turnInbox: createTurnInboxRepositoryMemory() });
    expect(replyOf(await world.run("inboxStatus", { seat: "builder-a", id: "never" }))).toEqual({
      refused: "unknown-id",
      durable: true,
    });
  });
});
