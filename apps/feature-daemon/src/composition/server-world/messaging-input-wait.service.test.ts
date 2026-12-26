import { describe, expect, test } from "bun:test";
import { accepted, createMessagingWorld, seatName, settle } from "./_messaging-world.ts";

/** Far longer than any wait of the daemon's own. */
const AN_HOUR_MS = 3_600_000;

// A message sent to a claude seat whose program has just started, before it draws its input box: on November 17
// a writer seat was sent its task the moment it started, the closed loop cleared an input that was not drawn
// yet, never saw it empty, and failed the message two seconds later, before Claude Code could take it.

describe("a message to a seat whose program has not drawn its input box yet", () => {
  test("waits for as long as the box is away and goes once it is drawn; the other queues run in order", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b", "builder-c"]);
    world.terminal("builder-a").startUp();
    world.terminal("builder-c").startUp();
    const absent = accepted(world.messaging, { recipient: "builder-c", text: "your task" });
    const first = accepted(world.messaging, { recipient: "builder-a", text: "first" });
    const second = accepted(world.messaging, { recipient: "builder-a", text: "second" });
    const other = accepted(world.messaging, { recipient: "builder-b", text: "elsewhere" });

    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("queued");
    expect(world.outbox.get(second.messageId)?.state).toBe("queued");
    expect(world.outbox.get(other.messageId)?.state).toBe("actuated");

    world.clock.advance(AN_HOUR_MS);
    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("queued");
    expect(world.typed("builder-a")).toBe("");

    expect(world.outbox.get(absent.messageId)?.state).toBe("queued");
    world.terminal("builder-a").finishStarting();
    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("actuated");
    expect(world.pasted.map((paste) => `${paste.seat}: ${paste.text}`)).toEqual([
      "builder-b: host: elsewhere",
      "builder-a: host: first",
      "builder-a: host: second",
    ]);

    // The seat still without its box waits on, and a seat that ends settles its message.
    const waiting = world.messaging.deliveryStatus(absent.messageId);
    if (waiting === undefined) {
      throw new Error("the outbox lost the message");
    }
    expect(waiting.state).toBe("queued");
    expect(world.messaging.waitReasonOf(waiting)).toBe("input-not-shown");
    expect(world.typed("builder-c")).toBe("");
    await world.features.seats.kill(seatName("builder-c"));
    await settle();
    await world.pumpThrough();
    expect(world.outbox.get(absent.messageId)).toMatchObject({ state: "failed", failureReason: "seat gone" });
  });
});

describe("a message to a seat whose terminal holder is out of reach", () => {
  test("waits, says what for, and goes once the holder is back, and fails only for a terminal that is closed", async () => {
    for (const refusal of ["holderUnreachable", "holderBacklogged", "holderDetached"] as const) {
      const world = await createMessagingWorld(["builder-a"]);
      const process = world.features.processOf(seatName("builder-a"));
      process.refuseInput(refusal);
      const { messageId } = accepted(world.messaging, { recipient: "builder-a", text: "your task" });
      await world.pumpThrough();
      const waiting = world.messaging.deliveryStatus(messageId);
      expect(waiting, refusal).toMatchObject({ state: "queued", failureReason: undefined });
      expect(waiting && world.messaging.waitReasonOf(waiting), refusal).toBe("terminal-unreachable");
      expect(world.pasted, refusal).toEqual([]);

      process.refuseInput(undefined);
      await world.pumpThrough();
      expect(world.outbox.get(messageId)?.state, refusal).toBe("actuated");
      expect(world.pasted, refusal).toHaveLength(1);
    }
    const closed = await createMessagingWorld(["builder-a"]);
    closed.features.processOf(seatName("builder-a")).refuseInput("terminalClosed");
    const { messageId } = accepted(closed.messaging, { recipient: "builder-a", text: "your task" });
    await closed.pumpThrough();
    expect(closed.outbox.get(messageId)?.state).toBe("failed");
  });
});
