import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { connectTo, startFakeDaemon, withHello } from "./_fake-daemon.ts";
import { CLIENT_EVENT_LIMITS } from "./frame-exchange.service.ts";
import type { SeatdClient } from "./seatd-client.ts";

/** A consumer that does not read its events: the connection holds a bounded number, then says so. */

const SEAT = "probe";

/** Events past the count bound, enough to pass it however the socket splits them. */
const EXTRA_EVENTS = 1000;

/** One large output chunk: its estimated weight is far past the count bound's share of the byte bound. */
const LARGE_CHUNK_CHARACTERS = 100_000;
const LARGE_CHUNK = "x".repeat(LARGE_CHUNK_CHARACTERS);

/** More large chunks than the byte bound holds, and the count bound never comes near. */
const LARGE_CHUNK_COUNT = 120;

/** Events a healthy reader gets while a neighbour overloads. */
const HEALTHY_EVENTS = 200;

/** Times the event bound's worth of events a keeping-up reader is sent. */
const REPEATS = 3;

/** Events before a close or a hang-up that nobody has read. */
const UNREAD_EVENTS = 20;

/** The longest a test waits for a failure to show, in milliseconds. */
const FAILURE_WAIT_MS = 5000;

/** How often it looks, in milliseconds. */
const FAILURE_POLL_MS = 5;

/** The fake daemon does not hold back what a full socket refuses, so it pauses between sends. */
const SMALL_EVENT_PAUSE_EVERY = 128;

type FakeDaemon = ReturnType<typeof startFakeDaemon>;

function subscribedDaemon(): FakeDaemon {
  return startFakeDaemon(
    withHello((_frame, send) => send({ ok: true, result: { seat: SEAT, subscribed: true } })),
  );
}

/** A read barrier too: the daemon answers in order, so once its reply arrives every earlier event was decoded. */
async function subscribe(client: SeatdClient): Promise<boolean> {
  return (await client.subscribe(SEAT)).ok;
}

function chunkOf(event: { readonly kind: string; readonly chunk?: string }): string {
  return event.chunk ?? event.kind;
}

async function drain(client: SeatdClient): Promise<string[]> {
  const seen: string[] = [];
  for await (const event of client.events()) {
    seen.push(chunkOf(event));
  }
  return seen;
}

function numbered(count: number): string[] {
  return Array.from({ length: count }, (_value, n) => String(n));
}

/** Sends `count` events, pausing every `pauseEvery` so the client's socket reads them as they come. */
async function flood(
  daemon: FakeDaemon,
  count: number,
  textFor: (n: number) => string,
  pauseEvery = SMALL_EVENT_PAUSE_EVERY,
): Promise<void> {
  for (let n = 0; n < count; n += 1) {
    daemon.send({ type: "event", event: "output", seat: SEAT, data: textFor(n) });
    if (n % pauseEvery === 0) {
      await Bun.sleep(0);
    }
  }
}

async function waitForFailure(client: SeatdClient): Promise<void> {
  const deadline = Date.now() + FAILURE_WAIT_MS;
  while (client.failure === undefined && Date.now() < deadline) {
    await Bun.sleep(FAILURE_POLL_MS);
  }
}

function reasonOf(client: SeatdClient): string | undefined {
  return client.failure?.reason;
}

test("events nobody reads end the connection with an overload failure, and the admitted ones arrive in order", async () => {
  const daemon = subscribedDaemon();
  const client = await connectTo(daemon);
  try {
    expect(await subscribe(client)).toBe(true);
    await flood(daemon, CLIENT_EVENT_LIMITS.maxEvents + EXTRA_EVENTS, String);
    await waitForFailure(client);
    expect(client.failure?.kind).toBe("transport");
    expect(reasonOf(client)).toContain("overloaded");
    expect(reasonOf(client)).toContain("skipped silently");
    expect(client.isOpen).toBe(false);
    const seen = await drain(client);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.length).toBeLessThanOrEqual(CLIENT_EVENT_LIMITS.maxEvents);
    // No gap: what arrived is the unbroken start of what was sent.
    expect(seen).toEqual(numbered(seen.length));
    expect((await client.subscribe(SEAT)).ok).toBe(false);
  } finally {
    client.close();
    daemon.stop();
  }
});

test("a few very large events also end the connection, by weight, long before the count bound", async () => {
  const daemon = subscribedDaemon();
  const client = await connectTo(daemon);
  try {
    expect(await subscribe(client)).toBe(true);
    await flood(daemon, LARGE_CHUNK_COUNT, () => LARGE_CHUNK, 1);
    await waitForFailure(client);
    expect(reasonOf(client)).toContain("overloaded");
    const seen = await drain(client);
    expect(seen.length).toBeLessThan(LARGE_CHUNK_COUNT);
    expect(seen.every((chunk) => chunk === LARGE_CHUNK)).toBe(true);
  } finally {
    client.close();
    daemon.stop();
  }
});

/** A frame whose weight is its seat name, not its output text. */
function longSeatFrame(text: string): JsonObject {
  return { type: "event", event: "output", seat: text, data: "" };
}

/** A frame whose weight is the name of an event kind this build does not know. */
function longKindFrame(text: string): JsonObject {
  return { type: "event", event: text, seat: SEAT };
}

const HEAVY_FRAMES: readonly (readonly [string, (text: string) => JsonObject])[] = [
  ["seat name", longSeatFrame],
  ["event kind this build does not know", longKindFrame],
];

for (const [name, frameOf] of HEAVY_FRAMES) {
  test(`events heavy only in their ${name} also end the connection by weight`, async () => {
    const daemon = subscribedDaemon();
    const client = await connectTo(daemon);
    try {
      expect(await subscribe(client)).toBe(true);
      for (let n = 0; n < LARGE_CHUNK_COUNT; n += 1) {
        daemon.send(frameOf(LARGE_CHUNK));
        await Bun.sleep(0);
      }
      await waitForFailure(client);
      expect(reasonOf(client)).toContain("overloaded");
      expect((await drain(client)).length).toBeLessThan(LARGE_CHUNK_COUNT);
    } finally {
      client.close();
      daemon.stop();
    }
  });
}

test("a reader that keeps up receives far more than the bound, with no failure", async () => {
  const daemon = subscribedDaemon();
  const client = await connectTo(daemon);
  try {
    expect(await subscribe(client)).toBe(true);
    const total = CLIENT_EVENT_LIMITS.maxEvents * REPEATS;
    let received = 0;
    const reading = (async (): Promise<void> => {
      for await (const _event of client.events()) {
        received += 1;
        if (received === total) {
          return;
        }
      }
    })();
    await flood(daemon, total, String);
    await reading;
    expect(received).toBe(total);
    expect(client.failure).toBeUndefined();
  } finally {
    client.close();
    daemon.stop();
  }
});

test("one connection overloading leaves another consumer's connection working", async () => {
  const slowDaemon = subscribedDaemon();
  const healthyDaemon = subscribedDaemon();
  const slow = await connectTo(slowDaemon);
  const healthy = await connectTo(healthyDaemon);
  try {
    expect(await subscribe(slow)).toBe(true);
    expect(await subscribe(healthy)).toBe(true);
    const healthyEvents: string[] = [];
    const reading = (async (): Promise<void> => {
      for await (const event of healthy.events()) {
        healthyEvents.push(chunkOf(event));
        if (healthyEvents.length === HEALTHY_EVENTS) {
          return;
        }
      }
    })();
    await flood(slowDaemon, CLIENT_EVENT_LIMITS.maxEvents + EXTRA_EVENTS, String);
    await flood(healthyDaemon, HEALTHY_EVENTS, (n) => `h${n}`);
    await reading;
    await waitForFailure(slow);
    expect(slow.failure).toBeDefined();
    expect(healthy.failure).toBeUndefined();
    expect(healthyEvents).toEqual(Array.from({ length: HEALTHY_EVENTS }, (_value, n) => `h${n}`));
    expect((await healthy.subscribe(SEAT)).ok).toBe(true);
  } finally {
    slow.close();
    healthy.close();
    slowDaemon.stop();
    healthyDaemon.stop();
  }
});

test("closing the client after an overload still hands over the admitted events, in order", async () => {
  const daemon = subscribedDaemon();
  const client = await connectTo(daemon);
  try {
    expect(await subscribe(client)).toBe(true);
    await flood(daemon, CLIENT_EVENT_LIMITS.maxEvents + EXTRA_EVENTS, String);
    await waitForFailure(client);
    expect(reasonOf(client)).toContain("overloaded");
    client.close();
    const seen = await drain(client);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual(numbered(seen.length));
    // The overload stays the cause: a later close does not replace it.
    expect(reasonOf(client)).toContain("overloaded");
  } finally {
    client.close();
    daemon.stop();
  }
});

test("closing the client hands over the events already received, and then ends", async () => {
  const daemon = subscribedDaemon();
  const client = await connectTo(daemon);
  try {
    expect(await subscribe(client)).toBe(true);
    await flood(daemon, UNREAD_EVENTS, String);
    expect(await subscribe(client)).toBe(true);
    client.close();
    expect(await drain(client)).toEqual(numbered(UNREAD_EVENTS));
  } finally {
    client.close();
    daemon.stop();
  }
});

test("closing the socket from the daemon's side still hands over the events already received", async () => {
  const daemon = subscribedDaemon();
  const client = await connectTo(daemon);
  try {
    expect(await subscribe(client)).toBe(true);
    await flood(daemon, UNREAD_EVENTS, String);
    expect(await subscribe(client)).toBe(true);
    daemon.disconnect();
    await waitForFailure(client);
    expect(await drain(client)).toEqual(numbered(UNREAD_EVENTS));
  } finally {
    client.close();
    daemon.stop();
  }
});
