import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { INBOX_MAX_LINE_BYTES } from "@seatd/protocol/inbox";
import { type QueueWorld, queueWorld } from "./_turn-queue-world.ts";
import { createInboxConnection, type InboxConnection } from "./inbox-connection.service.ts";
import { createInboxTransportMemory, type InboxTransportMemory } from "./inbox-transport.memory.ts";
import type { InboxTransport } from "./inbox-transport.port.ts";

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
  test("a retry from another connector cannot rewrite who admitted the verbatim message", async () => {
    const world = queueWorld();
    const original = { pid: 121, start: "1900" };
    const first = createInboxTransportMemory();
    const request = { v: 1, id: "receipt", text: "  leave this alone  ", from: "claimed-name" };
    const connection = createInboxConnection({
      queue: world.queue,
      transport: { ...first, senderPeer: () => original },
    });
    connection.received(line(request));
    connection.closed();
    const retry = createInboxTransportMemory();
    const second = createInboxConnection({
      queue: world.queue,
      transport: { ...retry, senderPeer: () => ({ pid: 122, start: "1911" }) },
    });
    second.received(line({ ...request, from: "other" }));
    expect(retry.lines()[0]).toEqual(first.lines()[0]);
    expect(world.inbox.find(world.seat, request.id)).toMatchObject({
      sender: request.from,
      senderPeer: original,
      text: request.text,
    });
    second.closed();
    await world.settle();
  });
  test("hello negotiates durability; messages and unknown ids get durable answers without asking", async () => {
    const { world, transport, connection } = connected();
    connection.received(line({ v: 1, hello: true }));
    connection.received(line({ v: 1, status: "missing" }));
    connection.received(line({ v: 1, id: "m1", text: "older clients still read this" }));
    await world.settle();

    expect(transport.lines().slice(0, HELLO_AND_FIRST_ANSWERS)).toEqual([
      { hello: true, receipt: "done", rev: 4, durable: true, keepsMs: 604_800_000 },
      { id: "missing", receipt: "refused", reason: "unknown-id", durable: true },
      { id: "m1", receipt: "accepted", ahead: 0, from: "inbox", durable: true },
    ]);
  });

  test("a malformed line does not lose a fragmented tail or split escaped newlines in the next batch", async () => {
    const { world, transport, connection } = connected();
    const first = line({ v: 1, id: "m1", text: "first", from: "phone" });
    const second = line({ v: 1, id: "m2", text: "second\nline" });
    const malformed = encoder.encode("this is not json\n");
    connection.received(new Uint8Array([...malformed, ...first.slice(0, FIRST_CUT)]));
    connection.received(first.slice(FIRST_CUT, SECOND_CUT));
    expect(transport.lines()).toEqual([expect.objectContaining({ receipt: "refused", reason: "malformed" })]);
    connection.received(new Uint8Array([...first.slice(SECOND_CUT), ...second]));
    await world.settle();

    expect(receiptsOf(transport.lines(), "m1")).toEqual(["accepted", "entering", "entered"]);
    expect(receiptsOf(transport.lines(), "m2")).toEqual(["accepted", "entering", "entered"]);
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["first", "second\nline"]);
  });
});

describe("the per-connection line limit", () => {
  test("an oversized frame closes only its own stream, with or without the final newline", async () => {
    const { world, transport, connection } = connected();
    const partial = createInboxTransportMemory();
    const peer = createInboxConnection({ queue: world.queue, transport: partial });
    peer.received(encoder.encode("x".repeat(INBOX_MAX_LINE_BYTES)));
    expect(partial.state.hasEnded).toBe(false);
    expect(partial.lines()).toEqual([]);

    connection.received(encoder.encode(`${"x".repeat(INBOX_MAX_LINE_BYTES + 1)}\n{"v":1,"hello":true}\n`));
    await world.settle();
    expect(transport.lines()).toEqual([expect.objectContaining({ receipt: "refused", reason: "too-large" })]);
    expect(transport.lines()[0]).not.toHaveProperty("id");
    expect(transport.state.hasEnded).toBe(true);
    expect(partial.state.hasEnded).toBe(false);
    peer.received(encoder.encode("x"));
    expect(partial.lines()).toEqual(transport.lines());
    expect(partial.state.hasEnded).toBe(true);
  });
});

describe("replay across connections", () => {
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
    expect(receiptsOf(first.transport.lines(), "m1")).toEqual(["accepted", "held"]);
  });
});

describe("backpressure", () => {
  test("a blocked sender and a replaying peer see identical receipts from one entry, even with short writes", async () => {
    const { world, transport, connection } = connected();
    transport.limit(0);
    const request = line({ v: 1, id: "m1", text: "once" });
    connection.received(request);
    await world.settle();
    expect(transport.lines()).toEqual([]);

    const replay = createInboxTransportMemory();
    const peer = createInboxConnection({ queue: world.queue, transport: replay });
    peer.received(request);
    await world.settle();
    expect(receiptsOf(replay.lines(), "m1")).toEqual(["accepted", "entering", "entered"]);
    expect(world.entry.entered()).toHaveLength(1);

    transport.limit(BYTES_AT_A_TIME);
    for (let turn = 0; turn < DRAIN_TURNS; turn += 1) {
      connection.drained();
    }
    const drained = transport.lines();
    expect(drained).toEqual(replay.lines());
    transport.release();
    connection.drained();
    expect(transport.lines()).toEqual(drained);
  });

  test("end writes what is unsent, then ends the connection", async () => {
    const { world, transport, connection } = connected();
    world.entry.setBox("a draft");
    connection.received(line({ v: 1, id: "m1", text: "waiting" }));
    await world.settle();
    transport.limit(0);
    world.queue.seatEnded("seat-gone");
    expect(receiptsOf(transport.lines(), "m1")).toEqual(["accepted", "held"]);
    transport.release();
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
    expect(receiptsOf(live, "m1")).toEqual(["entering", "entered"]);
  });
});

describe("broken client sockets never crash the daemon", () => {
  test("write() throwing or returning -1 tears down cleanly and drops the follower without throwing", async () => {
    for (const mode of ["throw", "negative"] as const) {
      const world = queueWorld();
      const logger = createMemoryLogger();
      let isDestroyed = false;
      const transport: InboxTransport = {
        write: (): number => {
          if (mode === "throw") {
            throw new Error("EPIPE");
          }
          return -1;
        },
        end: (): void => {
          throw new Error("end after broken pipe");
        },
        destroy: (): void => {
          isDestroyed = true;
        },
      };
      const connection = createInboxConnection({ queue: world.queue, transport, logger });

      expect(() => connection.received(line({ v: 1, hello: true }))).not.toThrow();
      expect(isDestroyed).toBe(true);
      expect(() => connection.drained()).not.toThrow();
      expect(() => connection.end()).not.toThrow();
      expect(logger.lines().some((entry) => entry.level === "warn")).toBe(true);
      await world.settle();
    }
  });

  test("end() throwing during teardown is caught and logged without crashing", () => {
    const world = queueWorld();
    const logger = createMemoryLogger();
    const transport: InboxTransport = {
      write: (bytes: Uint8Array): number => bytes.byteLength,
      end: (): void => {
        throw new Error("socket already closed");
      },
      destroy: (): void => undefined,
    };
    const connection = createInboxConnection({ queue: world.queue, transport, logger });

    expect(() => connection.end()).not.toThrow();
    expect(logger.lines().some((entry) => entry.level === "warn")).toBe(true);
  });
});
