import { describe, expect, test } from "bun:test";
import { INBOX_MAX_LINE_BYTES } from "@seatd/protocol/inbox";
import { type QueueWorld, queueWorld } from "./_turn-queue-world.ts";
import { createInboxConnection, type InboxConnection } from "./inbox-connection.service.ts";
import { createInboxTransportMemory, type InboxTransportMemory } from "./inbox-transport.memory.ts";

const encoder = new TextEncoder();
const HELLO_AND_FIRST_ANSWERS = 3;
const FIRST_CUT = 5;
const SECOND_CUT = 12;
const BYTES_AT_A_TIME = 7;
const DRAIN_TURNS = 200;

function line(value: unknown): Uint8Array {
  return encoder.encode(`${JSON.stringify(value)}\n`);
}

function receiptsOf(lines: readonly unknown[], id: string): string[] {
  return lines.flatMap((answer) => {
    if (
      typeof answer === "object" &&
      answer !== null &&
      "id" in answer &&
      answer.id === id &&
      "receipt" in answer
    ) {
      return [String(answer.receipt)];
    }
    return [];
  });
}

interface Connected {
  readonly world: QueueWorld;
  readonly transport: InboxTransportMemory;
  readonly connection: InboxConnection;
}

function connected(): Connected {
  const world = queueWorld();
  const transport = createInboxTransportMemory();
  const connection = createInboxConnection({ queue: world.queue, transport });
  return { world, transport, connection };
}

describe("one connection to a seat's inbox", () => {
  test("hello negotiates durability; messages and unknown ids get durable answers without asking", async () => {
    const { world, transport, connection } = connected();
    connection.received(line({ v: 1, hello: true }));
    connection.received(line({ v: 1, status: "missing" }));
    connection.received(line({ v: 1, id: "m1", text: "older clients still read this" }));
    await world.settle();

    expect(transport.lines().slice(0, HELLO_AND_FIRST_ANSWERS)).toEqual([
      { hello: true, receipt: "done", rev: 2, durable: true, keepsMs: 604_800_000 },
      { id: "missing", receipt: "refused", reason: "unknown-id", durable: true },
      { id: "m1", receipt: "accepted", ahead: 0, from: "inbox", durable: true },
    ]);
  });

  test("a message line is answered accepted, entering, entered, and two messages get their answers by id", async () => {
    const { world, transport, connection } = connected();

    connection.received(line({ v: 1, id: "m1", text: "first", from: "phone" }));
    connection.received(line({ v: 1, id: "m2", text: "second\nline" }));
    await world.settle();

    expect(receiptsOf(transport.lines(), "m1")).toEqual(["accepted", "entering", "entered"]);
    expect(receiptsOf(transport.lines(), "m2")).toEqual(["accepted", "entering", "entered"]);
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["first", "second\nline"]);
  });

  test("a line split over three chunks is read once", async () => {
    const { world, transport, connection } = connected();
    const whole = line({ v: 1, id: "m1", text: "split" });

    connection.received(whole.slice(0, FIRST_CUT));
    connection.received(whole.slice(FIRST_CUT, SECOND_CUT));
    expect(transport.lines()).toEqual([]);
    connection.received(whole.slice(SECOND_CUT));
    await world.settle();

    expect(receiptsOf(transport.lines(), "m1")).toEqual(["accepted", "entering", "entered"]);
    expect(world.entry.entered()).toHaveLength(1);
  });

  test("a malformed line is answered and the next line is still read", async () => {
    const { world, transport, connection } = connected();

    connection.received(encoder.encode("this is not json\n"));
    connection.received(line({ v: 1, id: "m1", text: "still read" }));
    await world.settle();

    expect(transport.lines()[0]).toMatchObject({ receipt: "refused", reason: "malformed" });
    expect(receiptsOf(transport.lines(), "m1")).toEqual(["accepted", "entering", "entered"]);
  });
});

describe("one connection to a seat's inbox (2)", () => {
  test("a too-large line is answered with no id and the connection ends", async () => {
    const { world, transport, connection } = connected();

    connection.received(encoder.encode(`${"x".repeat(INBOX_MAX_LINE_BYTES + 1)}\n`));
    await world.settle();

    expect(transport.lines()).toEqual([expect.objectContaining({ receipt: "refused", reason: "too-large" })]);
    expect(transport.lines()[0]).not.toHaveProperty("id");
    expect(transport.state.hasEnded).toBe(true);
  });

  test("a line that never ends is cut off at the cap, not held without bound", () => {
    const { transport, connection } = connected();

    connection.received(encoder.encode("x".repeat(INBOX_MAX_LINE_BYTES + 1)));

    expect(transport.lines()).toEqual([expect.objectContaining({ reason: "too-large" })]);
    expect(transport.state.hasEnded).toBe(true);
  });
});

describe("a connection dropped, and a transport that takes nothing", () => {
  test("a connection closed after accepted loses nothing: status on a new one replays and follows to entered", async () => {
    const first = connected();
    first.world.entry.setBox("a draft");
    first.connection.received(line({ v: 1, id: "m1", text: "keep me" }));
    await first.world.settle();
    first.connection.closed();

    const transport = createInboxTransportMemory();
    const second = createInboxConnection({ queue: first.world.queue, transport });
    second.received(line({ v: 1, status: "m1" }));
    await first.world.settle();
    expect(receiptsOf(transport.lines(), "m1")).toEqual(["accepted", "held"]);

    first.world.entry.setBox("");
    await first.world.tick();

    expect(receiptsOf(transport.lines(), "m1")).toEqual(["accepted", "held", "entering", "entered"]);
  });

  test("a repeated id on a new connection replays and nothing is entered twice", async () => {
    const first = connected();
    first.connection.received(line({ v: 1, id: "m1", text: "once" }));
    await first.world.settle();

    const transport = createInboxTransportMemory();
    const second = createInboxConnection({ queue: first.world.queue, transport });
    second.received(line({ v: 1, id: "m1", text: "once" }));
    await first.world.settle();

    expect(receiptsOf(transport.lines(), "m1")).toEqual(["accepted", "entering", "entered"]);
    expect(first.world.entry.entered()).toHaveLength(1);
  });
});

describe("a connection dropped, and a transport that takes nothing (2)", () => {
  test("a transport that takes nothing until drained gets every answer, in order, after it drains", async () => {
    const { world, transport, connection } = connected();
    transport.limit(0);

    connection.received(line({ v: 1, id: "m1", text: "hello" }));
    await world.settle();
    expect(transport.lines()).toEqual([]);

    transport.release();
    connection.drained();

    expect(receiptsOf(transport.lines(), "m1")).toEqual(["accepted", "entering", "entered"]);
  });

  test("a transport that takes a few bytes at a time still gets every answer whole", async () => {
    const { world, transport, connection } = connected();
    transport.limit(BYTES_AT_A_TIME);

    connection.received(line({ v: 1, id: "m1", text: "hello" }));
    await world.settle();
    for (let turn = 0; turn < DRAIN_TURNS; turn += 1) {
      connection.drained();
    }

    expect(receiptsOf(transport.lines(), "m1")).toEqual(["accepted", "entering", "entered"]);
  });

  test("end writes what is unsent, then ends the connection", async () => {
    const { world, transport, connection } = connected();
    world.entry.setBox("a draft");
    connection.received(line({ v: 1, id: "m1", text: "waiting" }));
    await world.settle();
    world.queue.seatEnded("seat-gone");

    connection.end();

    expect(receiptsOf(transport.lines(), "m1")).toEqual(["accepted", "held", "refused"]);
    expect(transport.state.hasEnded).toBe(true);
  });
});

describe("a connection that asks to follow what it already follows", () => {
  test("a send, then status and pending on the same connection, replay on purpose but deliver each later live answer once", async () => {
    const { world, transport, connection } = connected();
    world.entry.setBox("a draft");
    connection.received(line({ v: 1, id: "m1", text: "waiting" }));
    connection.received(line({ v: 1, status: "m1" }));
    connection.received(line({ v: 1, pending: true }));
    await world.settle();
    const heardBefore = transport.lines().length;

    world.entry.setBox("");
    await world.tick();

    const live = transport.lines().slice(heardBefore);
    expect(
      live.filter(
        (answer) =>
          typeof answer === "object" &&
          answer !== null &&
          "receipt" in answer &&
          answer.receipt === "entering",
      ),
    ).toHaveLength(1);
    expect(
      live.filter(
        (answer) =>
          typeof answer === "object" &&
          answer !== null &&
          "receipt" in answer &&
          answer.receipt === "entered",
      ),
    ).toHaveLength(1);
  });
});
