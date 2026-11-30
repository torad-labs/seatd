import { expect, test } from "bun:test";
import { INBOX_MAX_LINE_BYTES } from "@seatd/protocol/inbox";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  type InboxExchangeFailure,
  type InboxSocket,
  type InboxSocketCallbacks,
  type InboxSocketConnect,
  runInboxExchange,
} from "./inbox-exchange.service.ts";

/*
 * Behavioral unit tests for `runInboxExchange` over an edge-fake socket: proves short writes, zero-byte
 * backpressure, multi-request FIFO queueing, `-1` write errors, synchronous write throws, and both outbound
 * and inbound `INBOX_MAX_LINE_BYTES` guards without touching real sockets.
 */

const SHORT_WRITE_BYTES = 1024;
const SMALL_CHUNK_BYTES = 17;
const LARGE_TEXT_BYTES = 60_000;
const OVER_LIMIT_BYTES: number = INBOX_MAX_LINE_BYTES + 1;
const HALF_OVER_LIMIT_BYTES: number = Math.floor(INBOX_MAX_LINE_BYTES / 2) + 2;
const MULTI_LINE_COUNT = 2500;
const MULTI_LINE_PAD_BYTES = 32;
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

interface FakeSocketEdge {
  readonly connect: InboxSocketConnect;
  receivedBytes(): Uint8Array;
  isTerminated(): boolean;
  triggerDrain(): void;
  deliverInbound(text: string): void;
}

function joinChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, part) => sum + part.byteLength, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  return combined;
}

function createFakeSocketEdge(onWrite: (bytes: Uint8Array, callIndex: number) => number): FakeSocketEdge {
  const captured: Uint8Array[] = [];
  let callbacksRef: InboxSocketCallbacks | undefined;
  let socketRef: InboxSocket | undefined;
  let isSocketTerminated = false;
  let writeCallCount = 0;

  const connect: InboxSocketConnect = (
    _socketPath: string,
    callbacks: InboxSocketCallbacks,
  ): Promise<void> => {
    callbacksRef = callbacks;
    const fakeSocket: InboxSocket = {
      write(bytes: Uint8Array): number {
        writeCallCount += 1;
        const accepted = onWrite(bytes, writeCallCount);
        if (accepted > 0) {
          captured.push(bytes.slice(0, accepted));
        }
        return accepted;
      },
      terminate(): void {
        isSocketTerminated = true;
      },
    };
    socketRef = fakeSocket;
    queueMicrotask(() => {
      callbacks.open(fakeSocket);
    });
    return Promise.resolve();
  };

  return {
    connect,
    receivedBytes: (): Uint8Array => joinChunks(captured),
    isTerminated: (): boolean => isSocketTerminated,
    triggerDrain: (): void => {
      if (socketRef !== undefined) {
        callbacksRef?.drain(socketRef);
      }
    },
    deliverInbound: (text: string): void => {
      if (socketRef !== undefined) {
        callbacksRef?.chunk(socketRef, ENCODER.encode(text));
      }
    },
  };
}

function singleAnswerExchange(
  socketPath: string,
  payload: JsonObject,
  connect: InboxSocketConnect,
): Promise<Result<JsonObject, InboxExchangeFailure>> {
  return runInboxExchange<JsonObject>(
    socketPath,
    (io) => ({
      onOpen(): void {
        io.writeRequest(payload);
      },
      onLine(answer: JsonObject): Result<JsonObject, InboxExchangeFailure> {
        return ok(answer);
      },
      onClosed(): Result<JsonObject, InboxExchangeFailure> {
        return err({ code: "UNREACHABLE", reason: "closed before answering" });
      },
    }),
    { connect },
  );
}

test("short writes and zero-byte backpressure drain a large payload without truncation", async () => {
  const payload: JsonObject = { id: "big-1", text: "a".repeat(LARGE_TEXT_BYTES) };
  const expectedLine = `${JSON.stringify({ v: 1, ...payload })}\n`;
  const edge = createFakeSocketEdge((bytes, callIndex) => {
    if (callIndex === 2) {
      return 0;
    }
    return Math.min(bytes.byteLength, SHORT_WRITE_BYTES);
  });

  const pending = singleAnswerExchange("/fake/inbox.sock", payload, edge.connect);
  await Promise.resolve();

  let drains = 0;
  while (edge.receivedBytes().byteLength < ENCODER.encode(expectedLine).byteLength) {
    drains += 1;
    edge.triggerDrain();
  }
  expect(drains).toBeGreaterThan(1);
  expect(DECODER.decode(edge.receivedBytes())).toBe(expectedLine);

  edge.deliverInbound(`${JSON.stringify({ id: "big-1", receipt: "accepted", ahead: 0 })}\n`);
  expect(await pending).toEqual(ok({ id: "big-1", receipt: "accepted", ahead: 0 }));
  expect(edge.isTerminated()).toBe(true);
});

test("queued writes stay in strict FIFO order when a second request arrives mid-drain", async () => {
  const firstPayload: JsonObject = { id: "m1", text: "first-message-payload" };
  const secondPayload: JsonObject = { now: "m1" };
  const expectedStream = `${JSON.stringify({ v: 1, ...firstPayload })}\n${JSON.stringify({ v: 1, ...secondPayload })}\n`;
  const edge = createFakeSocketEdge((bytes) => Math.min(bytes.byteLength, SMALL_CHUNK_BYTES));

  const pending = runInboxExchange<JsonObject>(
    "/fake/inbox.sock",
    (io) => ({
      onOpen(): void {
        io.writeRequest(firstPayload);
        io.writeRequest(secondPayload);
      },
      onLine(answer: JsonObject): Result<JsonObject, InboxExchangeFailure> {
        return ok(answer);
      },
      onClosed(): Result<JsonObject, InboxExchangeFailure> {
        return err({ code: "UNREACHABLE", reason: "closed" });
      },
    }),
    { connect: edge.connect },
  );
  await Promise.resolve();

  while (edge.receivedBytes().byteLength < ENCODER.encode(expectedStream).byteLength) {
    edge.triggerDrain();
  }
  expect(DECODER.decode(edge.receivedBytes())).toBe(expectedStream);

  edge.deliverInbound(`${JSON.stringify({ now: "m1", receipt: "done" })}\n`);
  expect(await pending).toEqual(ok({ now: "m1", receipt: "done" }));
});

test("a -1 write error on initial write fails cleanly with UNREACHABLE and terminates", async () => {
  const edge = createFakeSocketEdge(() => -1);
  const result = await singleAnswerExchange("/fake/inbox.sock", { id: "m1", text: "hello" }, edge.connect);

  expect(result).toMatchObject({ ok: false, error: { code: "UNREACHABLE" } });
  expect(edge.isTerminated()).toBe(true);
});

test("a -1 write error during drain fails cleanly with UNREACHABLE instead of hanging", async () => {
  const edge = createFakeSocketEdge((bytes, callIndex) => {
    if (callIndex === 1) {
      return Math.min(bytes.byteLength, SMALL_CHUNK_BYTES);
    }
    return -1;
  });

  const pending = singleAnswerExchange(
    "/fake/inbox.sock",
    { id: "m2", text: "needs-more-than-one-chunk" },
    edge.connect,
  );
  await Promise.resolve();
  edge.triggerDrain();

  expect(await pending).toMatchObject({ ok: false, error: { code: "UNREACHABLE" } });
  expect(edge.isTerminated()).toBe(true);
});

test("a synchronous throw from socket.write fails cleanly with UNREACHABLE", async () => {
  const edge = createFakeSocketEdge(() => {
    throw new Error("EPIPE: broken pipe");
  });
  const result = await singleAnswerExchange("/fake/inbox.sock", { id: "m3", text: "hello" }, edge.connect);

  expect(result).toEqual(err({ code: "UNREACHABLE", reason: "EPIPE: broken pipe" }));
  expect(edge.isTerminated()).toBe(true);
});

test("outbound requests exceeding INBOX_MAX_LINE_BYTES fail with PROTOCOL without writing", async () => {
  const edge = createFakeSocketEdge((bytes) => bytes.byteLength);
  const result = await singleAnswerExchange(
    "/fake/inbox.sock",
    { id: "too-big", text: "x".repeat(OVER_LIMIT_BYTES) },
    edge.connect,
  );

  expect(result).toMatchObject({ ok: false, error: { code: "PROTOCOL" } });
  expect(edge.receivedBytes().byteLength).toBe(0);
  expect(edge.isTerminated()).toBe(true);
});

test("an outbound request at exact INBOX_MAX_LINE_BYTES (excluding LF) is written intact", async () => {
  const wrapper = JSON.stringify({ v: 1, id: "exact", text: "" });
  const room = INBOX_MAX_LINE_BYTES - ENCODER.encode(wrapper).byteLength;
  const payload: JsonObject = { id: "exact", text: "z".repeat(room) };
  const expectedLine = `${JSON.stringify({ v: 1, ...payload })}\n`;
  expect(ENCODER.encode(expectedLine).byteLength - 1).toBe(INBOX_MAX_LINE_BYTES);

  const edge = createFakeSocketEdge((bytes) => bytes.byteLength);
  const pending = singleAnswerExchange("/fake/inbox.sock", payload, edge.connect);
  await Promise.resolve();

  expect(DECODER.decode(edge.receivedBytes())).toBe(expectedLine);
  edge.deliverInbound(`${JSON.stringify({ id: "exact", receipt: "accepted", ahead: 0 })}\n`);
  expect(await pending).toEqual(ok({ id: "exact", receipt: "accepted", ahead: 0 }));
});

test("an unterminated inbound stream exceeding INBOX_MAX_LINE_BYTES fails with PROTOCOL", async () => {
  const edge = createFakeSocketEdge((bytes) => bytes.byteLength);
  const pending = singleAnswerExchange("/fake/inbox.sock", { pending: true }, edge.connect);
  await Promise.resolve();

  edge.deliverInbound("x".repeat(HALF_OVER_LIMIT_BYTES));
  edge.deliverInbound("y".repeat(HALF_OVER_LIMIT_BYTES));

  expect(await pending).toMatchObject({ ok: false, error: { code: "PROTOCOL" } });
  expect(edge.isTerminated()).toBe(true);
});

test("a newline-terminated inbound line exceeding INBOX_MAX_LINE_BYTES fails with PROTOCOL", async () => {
  const edge = createFakeSocketEdge((bytes) => bytes.byteLength);
  const pending = singleAnswerExchange("/fake/inbox.sock", { pending: true }, edge.connect);
  await Promise.resolve();

  edge.deliverInbound(`${"x".repeat(OVER_LIMIT_BYTES)}\n`);

  expect(await pending).toMatchObject({ ok: false, error: { code: "PROTOCOL" } });
  expect(edge.isTerminated()).toBe(true);
});

test("multiple small inbound lines totaling over INBOX_MAX_LINE_BYTES in one chunk succeed", async () => {
  const edge = createFakeSocketEdge((bytes) => bytes.byteLength);
  const seen: JsonObject[] = [];
  const pending = runInboxExchange<number>(
    "/fake/inbox.sock",
    (io) => ({
      onOpen(): void {
        io.writeRequest({ pending: true });
      },
      onLine(answer: JsonObject): Result<number, InboxExchangeFailure> | undefined {
        if (answer.pending === true) {
          return ok(seen.length);
        }
        seen.push(answer);
        return undefined;
      },
      onClosed(): Result<number, InboxExchangeFailure> {
        return err({ code: "UNREACHABLE", reason: "closed" });
      },
    }),
    { connect: edge.connect },
  );
  await Promise.resolve();

  const pad = "p".repeat(MULTI_LINE_PAD_BYTES);
  const lines: string[] = [];
  for (let index = 0; index < MULTI_LINE_COUNT; index += 1) {
    lines.push(JSON.stringify({ id: `m-${index}`, receipt: "accepted", detail: pad }));
  }
  lines.push(JSON.stringify({ pending: true, receipt: "done", count: MULTI_LINE_COUNT }));
  const bulkChunk = `${lines.join("\n")}\n`;
  expect(ENCODER.encode(bulkChunk).byteLength).toBeGreaterThan(INBOX_MAX_LINE_BYTES);

  edge.deliverInbound(bulkChunk);
  expect(await pending).toEqual(ok(MULTI_LINE_COUNT));
});
