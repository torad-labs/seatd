import { describe, expect, test } from "bun:test";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import { accepted, createMessagingWorld, settle } from "./_messaging-world.ts";

// Two seats whose later messages are held for a modal, each marked by a look that came while its lane ran: the
// lanes look again once, each for itself, and then wait for the next look. They never send each other round.

/** The most outbox listings the looks may take here; two held lanes need a handful. */
const MOST_LISTINGS = 60;
/** The listing that fails: a lane that looks again with nothing new ends in an error instead of a hang. */
const RUNAWAY_LISTING = 500;

describe("messaging lanes that hold on a modal while looks keep coming", () => {
  test("two held lanes look again once each, not forever, and stay held", async () => {
    let listings = 0;
    const inner = createDeliveryRepositoryMemory();
    const outbox: DeliveryRepository = {
      ...inner,
      listByState: (state: StoredDelivery["state"]) => {
        listings += 1;
        if (listings > RUNAWAY_LISTING) {
          throw new Error("the lanes kept looking with nothing new to look at");
        }
        return inner.listByState(state);
      },
    };
    const world = await createMessagingWorld(["builder-a", "builder-b"], { openOutbox: () => outbox });
    const releaseA = world.terminal("builder-a").holdEcho();
    const releaseB = world.terminal("builder-b").holdEcho();

    accepted(world.messaging, { recipient: "builder-a", text: "first for a" });
    accepted(world.messaging, { recipient: "builder-b", text: "first for b" });
    const firstLook = world.pump();
    await settle();
    world.terminal("builder-a").showModal();
    world.terminal("builder-b").showModal();
    const behindA = accepted(world.messaging, { recipient: "builder-a", text: "behind a" });
    const behindB = accepted(world.messaging, { recipient: "builder-b", text: "behind b" });
    const secondLook = world.pump();
    await settle();

    releaseA();
    releaseB();
    await Promise.all([firstLook, secondLook]);

    expect(listings).toBeLessThan(MOST_LISTINGS);
    for (const row of [behindA, behindB]) {
      expect(world.outbox.get(row.messageId)?.state).toBe("actuating");
      expect(world.outbox.get(row.messageId)?.heldAt).toBeDefined();
    }
  });
});

test("a message withdrawn while the one ahead of it is being typed is never typed itself", async () => {
  const world = await createMessagingWorld(["builder-a"]);
  const release = world.terminal("builder-a").holdEcho();
  accepted(world.messaging, { recipient: "builder-a", text: "first" });
  const { messageId } = accepted(world.messaging, { recipient: "builder-a", text: "never mind" });
  const last = accepted(world.messaging, { recipient: "builder-a", text: "last" });
  const look = world.pump();
  await settle();
  expect(world.messaging.withdraw(messageId, "sender")).toBe(true);
  release();
  await look;
  expect(world.pasted.map((paste) => paste.text)).toEqual(["host: first", "host: last"]);
  expect(world.outbox.get(messageId)?.state).toBe("failed");
  expect(world.outbox.get(last.messageId)?.state).not.toBe("queued");
});

test("a withdrawal goes by the message as it is now, not as its sender last read it", async () => {
  const world = await createMessagingWorld(["builder-a"]);
  const { messageId } = accepted(world.messaging, { recipient: "builder-a", text: "your task" });
  expect(world.messaging.deliveryStatus(messageId)?.state).toBe("queued");
  await world.pumpThrough();
  expect(world.messaging.withdraw(messageId, "sender")).toBe(false);
  expect(world.outbox.get(messageId)?.state).toBe("actuated");
  expect(world.messaging.withdraw("no-such-message", "sender")).toBe(false);
});
