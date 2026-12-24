import { expect, jest, test } from "bun:test";
import type { PeerDelivery, PeerWireMessage } from "./acp-peer.types.ts";
import { createPeerDeliveries } from "./acp-peer-inbox.service.ts";

/*
 * One peer message's way to `agy`: its record is written first, it is given second, and its sender is told
 * `delivered` only once it was given. A message that could not be given now keeps its record and waits for the next
 * attempt, which is what lets a conversation opened after a crash tell a message `agy` was given from one still
 * waiting (`acp-peer-owed.policy.ts`).
 */

const MESSAGE: PeerWireMessage = { kind: "message", text: "the cache is stale" };
/** Far longer than any wait a session puts a message through: opening `agy`, a long turn, a card left open. */
const HOUR_MS = 3_600_000;

function accepted(): {
  readonly deliveries: ReturnType<typeof createPeerDeliveries>;
  readonly delivery: Promise<PeerDelivery>;
  readonly outcome: Promise<{ readonly status: string; readonly detail?: string | undefined }>;
} {
  const deliveries = createPeerDeliveries();
  const held = Promise.withResolvers<PeerDelivery>();
  const outcome = deliveries.accept(MESSAGE, (delivery: PeerDelivery): void => held.resolve(delivery));
  return { deliveries, delivery: held.promise, outcome };
}

test("delivery records each attempt before handing it off, waiting for acceptance even after an hour", async () => {
  jest.useFakeTimers();
  try {
    const { delivery, outcome } = accepted();
    const peer = await delivery;
    const order: string[] = [];
    const record = async (): Promise<void> => {
      await Promise.resolve();
      order.push("recorded");
    };
    expect(
      await peer.deliver(record, () => {
        order.push("deferred");
        return false;
      }),
    ).toBe(false);
    expect(order).toEqual(["recorded", "deferred"]);
    expect(peer.isDropped()).toBe(false);
    jest.advanceTimersByTime(HOUR_MS);
    const stillWaiting = "still waiting";
    expect(await Promise.race([outcome, Promise.resolve(stillWaiting)])).toBe(stillWaiting);
    expect(peer.isDropped()).toBe(false);

    expect(
      await peer.deliver(record, () => {
        order.push("given");
        return true;
      }),
    ).toBe(true);
    expect(order).toEqual(["recorded", "deferred", "recorded", "given"]);
    expect(await outcome).toEqual({ status: "delivered" });
  } finally {
    jest.useRealTimers();
  }
});

test("a delivery dropped before or during recording is never given and late listeners see its exact verdict", async () => {
  const failures = [
    ["closed before recording", "session closed"],
    ["closed during recording", "session closed"],
    ["read-only transcript", "delivery failed"],
  ] as const;
  for (const [label, detail] of failures) {
    const { deliveries, delivery, outcome } = accepted();
    const peer = await delivery;
    const observed: string[] = [];
    if (label === "closed before recording") {
      deliveries.dropAll();
    }
    const given = await peer.deliver(
      async (): Promise<void> => {
        if (label === "read-only transcript") {
          throw new Error("transcript is read-only");
        }
        deliveries.dropAll();
        // The sender is told at once, while the record is still being written.
        await outcome;
      },
      (): boolean => {
        observed.push("given");
        return true;
      },
    );
    expect(given, label).toBe(false);
    expect(peer.isDropped(), label).toBe(true);
    expect(await outcome, label).toEqual({ status: "dropped", detail });
    peer.onDrop((reason: string): void => {
      observed.push(reason);
    });
    expect(observed, label).toEqual([detail]);
  }
});
