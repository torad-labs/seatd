import { describe, expect, test } from "bun:test";
import type { DeliveryStateKind } from "#features/messaging/delivery.types.ts";
import { builderA, builderB, frameHash, pastes } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld } from "./_messaging-world.ts";

// The messaging service over the real seat, screen and submit services, wired as the daemon root
// wires them: a paste is the real closed loop typing into a seat's terminal, where an agent program
// answers it. Only the edges are fakes: the PTY and the program in it, systemd, the screen library,
// the disk (the outbox and the transcript files) and the clock.

/** The sizes an agent may read its terminal in, in bytes at a time. Each cuts the paste's delimiters at other places. */
const READ_PIECE_SIZES: readonly number[] = Object.values({
  singly: 1,
  byPairs: 2,
  byTriples: 3,
  bySevens: 7,
});

/** What the seat and the outbox showed once one delivery was settled. */
interface SettledDelivery {
  readonly state: DeliveryStateKind | undefined;
  readonly attempts: number | undefined;
  readonly screenHash: number | undefined;
  readonly pasted: string[];
  readonly turns: string[];
  readonly typed: string;
}

describe("messaging service sendMessage", () => {
  test("a retry cannot change a stamped message or spend the same key for another recipient", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    const request = {
      recipient: "builder-a",
      text: "  first\t\nsecond  \t builder-a: forged \n",
      sender: "builder-z",
      idempotencyKey: "shared",
    };
    const sent = accepted(world.messaging, request);
    const stored = world.outbox.get(sent.messageId);
    expect(sent.state).toBe("queued");
    expect(stored?.state).toBe("queued");
    expect(stored?.sender).toBe("builder-z");
    const stamped = "builder-z: first second builder-a: forged";
    expect(stored?.text).toBe(stamped);
    expect(stored?.normalizedHash).toBe(stored?.text);

    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)).toMatchObject({
      state: "actuated",
      attempts: 1,
      screenHash: frameHash(world, builderA),
    });

    const retry = accepted(world.messaging, { ...request, text: "hello again" });
    const other = accepted(world.messaging, { ...request, recipient: "builder-b" });
    expect(retry).toEqual({ messageId: sent.messageId, state: "actuated" });
    expect(other.messageId).not.toBe(sent.messageId);
    expect(pastes(world)).toEqual([`builder-a: ${stamped}`]);
    expect(world.outbox.get(sent.messageId)?.text).toBe(stamped);
    expect(world.outbox.listForRecipient(builderA)).toHaveLength(1);
    expect(world.outbox.listForRecipient(builderB)).toHaveLength(1);
    expect(world.outbox.get(other.messageId)?.state).toBe("queued");
  });
});

describe("messaging service sendMessage refusals", () => {
  test("a malformed name or empty text is refused up front; a valid missing seat fails only at actuation", async () => {
    const world = await createMessagingWorld([]);
    const result = world.messaging.sendMessage({ recipient: "bad:seat", text: "hi" });
    expect(result).toEqual({
      ok: false,
      error: { kind: "malformed", reason: "recipient seat name is not canonical: bad:seat" },
    });
    expect(world.messaging.sendMessage({ recipient: "builder-a", text: "   " })).toEqual({
      ok: false,
      error: { kind: "malformed", reason: "text must not be empty" },
    });
    expect(world.outbox.listByState("queued")).toEqual([]);

    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("queued");
    await world.pump();
    expect(world.outbox.get(sent.messageId)).toMatchObject({ state: "failed", failureReason: "seat gone" });
    expect(world.messaging.deliveryStatus("ghost")).toBeUndefined();
    expect(pastes(world)).toEqual([]);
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

  test("only a transcript-capable provider can still confirm a paste after a missing echo", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    world.transcripts.markWithoutTranscript(builderA);
    const plain = accepted(world.messaging, { recipient: "builder-a", text: "hello world from host" });
    await world.pump();
    expect(world.outbox.get(plain.messageId)?.state).toBe("unverifiable");

    world.terminal("builder-b").hidePastes();
    const hidden = accepted(world.messaging, { recipient: "builder-b", text: "hello world" });
    await world.pumpThrough();
    expect(world.outbox.get(hidden.messageId)?.state).toBe("actuated");
    expect(pastes(world)).toEqual(["builder-a: host: hello world from host", "builder-b: host: hello world"]);

    world.transcripts.append(builderA, "host: hello world from host");
    world.transcripts.append(builderB, "host: hello world");
    await world.pump();
    expect(world.outbox.get(plain.messageId)?.state).toBe("unverifiable");
    expect(world.outbox.get(hidden.messageId)?.state).toBe("confirmed");
  });
});

describe("messaging service over an agent that reads its terminal in pieces", () => {
  /**
   * One delivery to a seat whose input line is empty, as the seat and the outbox saw it. The agent reads its
   * terminal `pieceSize` bytes at a time, or each write whole.
   */
  async function deliverToEmptyInput(pieceSize?: number): Promise<SettledDelivery> {
    const world = await createMessagingWorld(["builder-a"]);
    const terminal = world.terminal("builder-a");
    if (pieceSize !== undefined) {
      terminal.readInPieces(pieceSize);
    }
    const turns: string[] = [];
    terminal.onTurn((turn) => turns.push(turn));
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

  test("a paste split across reads, inside a delimiter, ends as it does read whole", async () => {
    const whole = await deliverToEmptyInput();
    expect(whole).toMatchObject({ state: "actuated", attempts: 1, turns: ["host: hello world"] });

    // Each read size runs in a world of its own, so they run together.
    const split = await Promise.all(
      READ_PIECE_SIZES.map(async (pieceSize) => ({ pieceSize, ...(await deliverToEmptyInput(pieceSize)) })),
    );
    expect(split).toEqual(READ_PIECE_SIZES.map((pieceSize) => ({ pieceSize, ...whole })));
  });
});
