import { expect, test } from "bun:test";
import type { PeerDelivery, PeerWireMessage } from "./acp-peer.types.ts";
import { createPeerDeliveries } from "./acp-peer-inbox.service.ts";

/*
 * One peer message's way to `agy`: its record is written first, it is given second, and its sender is told
 * `delivered` only once it was given. A message that could not be given now keeps its record and waits for the next
 * attempt, which is what lets a conversation opened after a crash tell a message `agy` was given from one still
 * waiting (`acp-peer-owed.policy.ts`).
 */

const MESSAGE: PeerWireMessage = { kind: "message", text: "the cache is stale" };
const TIMEOUT_MS = 60;
const SHORT_TIMEOUT_MS = 10;
/** Longer than SHORT_TIMEOUT_MS, so the deadline wins while the record is being written. */
const SLOW_RECORD_MS = 40;

function accepted(timeoutMs = TIMEOUT_MS): {
  readonly delivery: Promise<PeerDelivery>;
  readonly outcome: Promise<{ readonly status: string; readonly detail?: string | undefined }>;
} {
  const deliveries = createPeerDeliveries(timeoutMs);
  const held = Promise.withResolvers<PeerDelivery>();
  const outcome = deliveries.accept(MESSAGE, (delivery: PeerDelivery): void => held.resolve(delivery));
  return { delivery: held.promise, outcome };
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

test("a message that cannot be given now keeps its record, waits, and is delivered once by a later attempt", async () => {
  const { delivery, outcome } = accepted();
  const peer = await delivery;
  let records = 0;
  const record = async (): Promise<void> => {
    records += 1;
    await Promise.resolve();
  };

  expect(await peer.deliver(record, (): boolean => false)).toBe(false);
  expect(peer.isExpired()).toBe(false);
  expect(await peer.deliver(record, (): boolean => true)).toBe(true);
  expect(records).toBe(2);
  expect(await outcome).toEqual({ status: "delivered" });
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

test("a message that expires while its record is written is never given", async () => {
  const { delivery, outcome } = accepted(SHORT_TIMEOUT_MS);
  let gave = false;
  const given = await (await delivery).deliver(
    async (): Promise<void> => {
      await Bun.sleep(SLOW_RECORD_MS);
    },
    (): boolean => {
      gave = true;
      return true;
    },
  );

  expect(given).toBe(false);
  expect(gave).toBe(false);
  expect((await outcome).status).toBe("dropped");
});

test("a session that closes drops every message still on its way, and none is reported delivered", async () => {
  const deliveries = createPeerDeliveries(TIMEOUT_MS);
  const held = Promise.withResolvers<PeerDelivery>();
  const outcome = deliveries.accept(MESSAGE, (delivery: PeerDelivery): void => held.resolve(delivery));
  await held.promise;

  deliveries.dropAll();

  expect(await outcome).toEqual({ status: "dropped", detail: "session closed" });
});

test("registering onDrop after a delivery has already expired invokes the callback immediately", async () => {
  const deliveries = createPeerDeliveries(TIMEOUT_MS);
  const held = Promise.withResolvers<PeerDelivery>();
  const outcome = deliveries.accept(MESSAGE, (delivery: PeerDelivery): void => held.resolve(delivery));
  const peer = await held.promise;

  deliveries.dropAll();
  await outcome;

  const observed: string[] = [];
  peer.onDrop((detail: string): void => {
    observed.push(detail);
  });
  expect(observed).toEqual(["session closed"]);
});
