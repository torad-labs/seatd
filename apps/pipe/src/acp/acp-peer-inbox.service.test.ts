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

test("a message is recorded before it is given, and its sender told delivered only once it was", async () => {
  const { delivery, outcome } = accepted();
  const order: string[] = [];
  const given = await (await delivery).deliver(
    async (): Promise<void> => {
      order.push("recorded");
      await Promise.resolve();
    },
    (): boolean => {
      order.push("given");
      return true;
    },
  );

  expect(given).toBe(true);
  expect(order).toEqual(["recorded", "given"]);
  expect(await outcome).toEqual({ status: "delivered" });
});

test("a message waits as long as the session needs, and is still delivered once it can be given", async () => {
  jest.useFakeTimers();
  try {
    const { delivery, outcome } = accepted();
    const peer = await delivery;
    let recorded = false;
    const record = async (): Promise<void> => {
      await Promise.resolve();
      recorded = true;
    };
    const stillWaiting = "still waiting";

    expect(await peer.deliver(record, (): boolean => false)).toBe(false);
    expect(recorded).toBe(true);
    recorded = false;
    jest.advanceTimersByTime(HOUR_MS);

    expect(await Promise.race([outcome, Promise.resolve(stillWaiting)])).toBe(stillWaiting);
    expect(peer.isDropped()).toBe(false);
    expect(await peer.deliver(record, () => recorded)).toBe(true);
    expect(await outcome).toEqual({ status: "delivered" });
  } finally {
    jest.useRealTimers();
  }
});

test("a message whose record could not be written is dropped and never given", async () => {
  const { delivery, outcome } = accepted();
  let gave = false;
  const given = await (await delivery).deliver(
    (): Promise<void> => Promise.reject(new Error("transcript is read-only")),
    (): boolean => {
      gave = true;
      return true;
    },
  );

  expect(given).toBe(false);
  expect(gave).toBe(false);
  expect(await outcome).toEqual({ status: "dropped", detail: "delivery failed" });
});

test("a delivery dropped at session close during the record write cannot be given when the write completes", async () => {
  const { deliveries, delivery, outcome } = accepted();
  const peer = await delivery;
  const write = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  let given = false;
  const attempt = peer.deliver(
    () => {
      writing.resolve();
      return write.promise;
    },
    () => {
      given = true;
      return true;
    },
  );
  await writing.promise;
  deliveries.dropAll();
  const dropped = await outcome;
  write.resolve();
  expect(dropped).toEqual({ status: "dropped", detail: "session closed" });
  expect(await attempt).toBe(false);
  expect(given).toBe(false);
  expect(peer.isDropped()).toBe(true);
});

test("registering onDrop after a delivery was already dropped invokes the callback immediately", async () => {
  const { deliveries, delivery, outcome } = accepted();
  const peer = await delivery;

  deliveries.dropAll();
  expect(await outcome).toEqual({ status: "dropped", detail: "session closed" });

  const observed: string[] = [];
  peer.onDrop((detail: string): void => {
    observed.push(detail);
  });
  expect(observed).toEqual(["session closed"]);
});
