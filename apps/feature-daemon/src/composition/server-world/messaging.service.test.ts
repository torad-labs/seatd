import { describe, expect, test } from "bun:test";
import type { DeliveryStateKind } from "#features/messaging/delivery.types.ts";
import { builderA, builderB, frameHash, pastes } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld, type MessagingWorld } from "./_messaging-world.ts";

// The messaging service over the real seat, screen and submit services, wired as the daemon root
// wires them: a paste is the real closed loop typing into a seat's terminal, where an agent program
// answers it. Only the edges are fakes: the PTY and the program in it, systemd, the screen library,
// the disk (the outbox and the transcript files) and the clock.

/** The attempts the submit loop makes, as the memory world limits them, when its Enter never clears the input. */
const LOOP_MAX_ATTEMPTS = 3;
/**
 * The sizes an agent may read its terminal in, in bytes at a time. Each cuts the clear keys and the paste's
 * delimiters at other places.
 */
const READ_PIECE_SIZES: readonly number[] = Object.values({
  singly: 1,
  byPairs: 2,
  byTriples: 3,
  bySevens: 7,
});

/** What the seat and the outbox showed once one delivery over a draft was settled. */
interface DraftDelivery {
  readonly state: DeliveryStateKind | undefined;
  readonly attempts: number | undefined;
  readonly screenHash: number | undefined;
  readonly pasted: string[];
  readonly turns: string[];
  readonly typed: string;
}

describe("messaging service sendMessage", () => {
  test("validates and durably enqueues queued, returning never-delivered receipt", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const result = world.messaging.sendMessage({ recipient: "builder-a", text: "hello" });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.state).toBe("queued");
    expect(world.outbox.get(result.value.messageId)?.state).toBe("queued");
  });

  test("sender stamping collapses newlines so a body cannot forge a sender line", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const sent = accepted(world.messaging, {
      recipient: "builder-a",
      text: "first\nsecond\nbuilder-a: forged",
      sender: "host",
    });
    const stored = world.outbox.get(sent.messageId);
    expect(stored?.text).toBe("host: first second builder-a: forged");
    expect(stored?.text.includes("\n")).toBe(false);
    expect(stored?.normalizedHash).toBe("host: first second builder-a: forged");
  });
});

describe("messaging service sendMessage idempotency", () => {
  test("idempotency key dedupes and returns existing row state", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const first = accepted(world.messaging, {
      recipient: "builder-a",
      text: "hello",
      idempotencyKey: "key-9",
    });
    await world.pump();
    const second = accepted(world.messaging, {
      recipient: "builder-a",
      text: "hello again",
      idempotencyKey: "key-9",
    });
    expect(second).toEqual({ messageId: first.messageId, state: "actuated" });
    expect(world.outbox.listForRecipient(builderA)).toHaveLength(1);
    expect(pastes(world)).toEqual(["builder-a: host: hello"]);
  });

  test("the same idempotency key on a different recipient creates a second row", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    accepted(world.messaging, { recipient: "builder-a", text: "hello", idempotencyKey: "shared" });
    accepted(world.messaging, { recipient: "builder-b", text: "hello", idempotencyKey: "shared" });
    expect(world.outbox.listForRecipient(builderA)).toHaveLength(1);
    expect(world.outbox.listForRecipient(builderB)).toHaveLength(1);
  });
});

describe("messaging service sendMessage refusals", () => {
  test("malformed recipient is refused", async () => {
    const world = await createMessagingWorld([]);
    const result = world.messaging.sendMessage({ recipient: "bad:seat", text: "hi" });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.kind).toBe("malformed");
  });

  test("empty text is refused", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const result = world.messaging.sendMessage({ recipient: "builder-a", text: "   " });
    expect(result.ok).toBe(false);
    expect(world.outbox.listForRecipient(builderA)).toHaveLength(0);
  });
});

describe("messaging service actuation", () => {
  test("actuation records actuated with the loop's Enter presses and the frame's hash once it ended", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    // The agent takes the second Enter, so the loop presses twice.
    world.terminal("builder-a").ignoreEnter(1);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    await world.pumpThrough();
    const stored = world.outbox.get(sent.messageId);
    expect(stored?.state).toBe("actuated");
    expect(stored?.attempts).toBe(2);
    expect(stored?.screenHash).toBe(frameHash(world, builderA));
  });

  test("a message under 4 characters is confirmed by its loop seeing it submitted, and takes no transcript turn", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const short = accepted(world.messaging, { recipient: "builder-a", text: "ok" });

    await world.pump();
    expect(world.outbox.get(short.messageId)?.state).toBe("confirmed");
    expect(world.outbox.get(short.messageId)?.claim).toBeUndefined();

    const longer = accepted(world.messaging, { recipient: "builder-a", text: "okay" });
    await world.pump();
    world.transcripts.append(builderA, "host: okay, go ahead");
    await world.pump();
    expect(world.outbox.get(longer.messageId)?.state).toBe("confirmed");
  });

  test("a message under 4 characters whose loop did not see it submitted is unverifiable, never matched inside a longer turn", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").hidePastes();
    const short = accepted(world.messaging, { recipient: "builder-a", text: "ok" });

    await world.pumpThrough();
    expect(world.outbox.get(short.messageId)?.state).toBe("unverifiable");

    world.transcripts.append(builderA, "host: okay, go ahead");
    await world.pump();
    expect(world.outbox.get(short.messageId)?.state).toBe("unverifiable");
  });
});

describe("messaging service actuation outcomes", () => {
  test("the body is what is measured, so a short message from a long sender name is still too short to match", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").ignoreEnter();
    const short = accepted(world.messaging, {
      recipient: "builder-a",
      text: " y ",
      sender: "orchestrator-main",
    });

    await world.pumpThrough();
    expect(world.outbox.get(short.messageId)?.text).toBe("orchestrator-main: y");
    expect(world.outbox.get(short.messageId)?.state).toBe("unverifiable");
  });

  test("provider not confirmable goes unverifiable at actuation", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.transcripts.markWithoutTranscript(builderA);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world from host" });

    await world.pump();
    expect(world.outbox.get(sent.messageId)?.state).toBe("unverifiable");
    expect(pastes(world)).toEqual(["builder-a: host: hello world from host"]);
  });

  test("shell seat refuses with failed, and nothing is typed into it", async () => {
    const world = await createMessagingWorld([]);
    await world.seat("builder-a", { provider: "/bin/bash" });
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    await world.pump();
    const stored = world.outbox.get(sent.messageId);
    expect(stored?.state).toBe("failed");
    expect(stored?.failureReason).toBe("shell seat: submit types and executes");
    expect(world.typed("builder-a")).toBe("");
  });

  test("seat gone fails", async () => {
    const world = await createMessagingWorld([]);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    await world.pump();
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(pastes(world)).toEqual([]);
  });
});

describe("messaging service actuation by the loop", () => {
  test("a loop that never saw its Enter clear the input is answered, not refused: the row is actuated and keeps its attempts", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").ignoreEnter();
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    await world.pumpThrough();
    const stored = world.outbox.get(sent.messageId);
    expect(stored?.state).toBe("actuated");
    expect(stored?.failureReason).toBeUndefined();
    expect(stored?.attempts).toBe(LOOP_MAX_ATTEMPTS);
    expect(stored?.screenHash).toBe(frameHash(world, builderA));
  });

  test("a loop that sent the paste is actuated whatever it saw after", async () => {
    const faults: Record<string, (world: MessagingWorld) => void> = {
      "the paste never echoed": (world: MessagingWorld) => world.terminal("builder-a").hidePastes(),
      "the input never cleared": (world: MessagingWorld) => world.terminal("builder-a").ignoreEnter(),
    };
    // Each fault runs in a world of its own, so they run together.
    await Promise.all(
      Object.entries(faults).map(async ([fault, apply]) => {
        const world = await createMessagingWorld(["builder-a"]);
        apply(world);
        const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
        await world.pumpThrough();
        expect({ fault, state: world.outbox.get(sent.messageId)?.state }).toEqual({
          fault,
          state: "actuated",
        });
        expect(pastes(world)).toEqual(["builder-a: host: hello world"]);
      }),
    );
  });

  test("a loop that never saw the input clear sent only the clear keys, so the row fails and says nothing was pasted", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").keepInput("a draft the operator left");
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe("input did not clear: nothing pasted");
    expect(pastes(world)).toEqual([]);
  });

  test("a seat whose transcript is not written yet, as one spawned ad hoc with no declaration to name its provider, is still waited on, not unverifiable", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.transcripts.markNotWrittenYet(builderA);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world from a new folder" });

    await world.pump();
    await world.pump();
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
  });
});

describe("messaging service over an agent that reads its terminal in pieces", () => {
  /**
   * One delivery to a seat whose input line holds a draft the operator typed, which the loop's clear keys must
   * kill before its paste, as the seat and the outbox saw it. The agent reads its terminal `pieceSize` bytes at
   * a time, or each write whole.
   */
  async function deliverOverDraft(pieceSize?: number): Promise<DraftDelivery> {
    const world = await createMessagingWorld(["builder-a"]);
    const terminal = world.terminal("builder-a");
    if (pieceSize !== undefined) {
      terminal.readInPieces(pieceSize);
    }
    const turns: string[] = [];
    terminal.onTurn((turn) => turns.push(turn));
    world.features.seats.write(builderA, new TextEncoder().encode("a half-typed draft"));
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    await world.pumpThrough();
    const stored = world.outbox.get(sent.messageId);
    return {
      state: stored?.state,
      attempts: stored?.attempts,
      screenHash: stored?.screenHash,
      pasted: pastes(world),
      turns,
      typed: world.typed("builder-a"),
    };
  }

  test("clear keys and a paste split across reads, inside a delimiter or between Ctrl-A and Ctrl-K, end as they do read whole", async () => {
    const whole = await deliverOverDraft();
    expect(whole).toMatchObject({ state: "actuated", attempts: 1, turns: ["host: hello world"] });

    // Each read size runs in a world of its own, so they run together.
    const split = await Promise.all(
      READ_PIECE_SIZES.map(async (pieceSize) => ({ pieceSize, ...(await deliverOverDraft(pieceSize)) })),
    );
    expect(split).toEqual(READ_PIECE_SIZES.map((pieceSize) => ({ pieceSize, ...whole })));
  });
});
