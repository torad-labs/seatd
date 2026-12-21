import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { openPipeJournalFiles } from "./pipe-journal-files.adapter.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";
import { openPipeStreamV2Socket } from "./pipe-stream-v2-socket.adapter.ts";
import type { SocketRequest } from "./pipe-stream-v2-socket-bind.adapter.ts";

const MODE_MASK = 0o1000;
const PRIVATE_SOCKET_MODE = 0o600;
const CONCURRENT_READERS = 20;
const FLOOD_COUNT = 80;
const CHUNK_CHARS = 8192;
const SMALL_PENDING_BYTES = 16_384;
const SMALL_PENDING_CHUNKS = 4;
const PID = 7070;
const SEQ_TWO = 2;
const SEQ_THREE = 3;
const SEQ_FOUR = 4;
const SEQ_FIVE = 5;
const TIME_10 = 10;
const TIME_20 = 20;
const TIME_30 = 30;
const TIME_40 = 40;
const TIME_50 = 50;
const encoder = new TextEncoder();

interface SocketClient extends Disposable {
  readonly socket: Bun.Socket;
  readLines(count: number): Promise<string[]>;
  restLines(): Promise<string[]>;
}

interface SnapEnvelope {
  readonly kind: string;
  readonly snapshot: { readonly atSeq: number; readonly turns: readonly { readonly id: string }[] };
}

interface AckEnvelope {
  readonly kind: string;
  readonly watermark: { readonly consumer: string; readonly ackSeq: number };
}

function parseFrame(line: string | undefined): PipeStreamV2Frame {
  const parsed: PipeStreamV2Frame = JSON.parse(line ?? "{}");
  return parsed;
}

async function connectV2(socketPath: string, request: SocketRequest): Promise<SocketClient> {
  const decoder = new TextDecoder();
  const closed = Promise.withResolvers<void>();
  let changed = Promise.withResolvers<void>();
  let buffer = "";
  const lines: string[] = [];
  let isClosed = false;

  const socket = await Bun.connect({
    unix: socketPath,
    socket: {
      data(_peer: Bun.Socket, chunk: Uint8Array): void {
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          lines.push(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
        changed.resolve();
        changed = Promise.withResolvers<void>();
      },
      end(peer: Bun.Socket): void {
        peer.end();
      },
      close(): void {
        buffer += decoder.decode();
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          lines.push(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
        isClosed = true;
        changed.resolve();
        closed.resolve();
      },
      error(peer: Bun.Socket): void {
        peer.terminate();
      },
    },
  });
  const payload = encoder.encode(`${JSON.stringify(request)}\n`);
  const written = socket.write(payload);
  if (written !== payload.byteLength) {
    socket.terminate();
    throw new Error("short write sending stream-v2 socket request");
  }
  const hasEnough = (count: number): boolean => isClosed || lines.length >= count;
  return {
    socket,
    async readLines(count: number): Promise<string[]> {
      while (!hasEnough(count)) {
        await changed.promise;
      }
      return lines.splice(0, count);
    },
    async restLines(): Promise<string[]> {
      await closed.promise;
      return lines.splice(0, lines.length);
    },
    [Symbol.dispose](): void {
      socket.terminate();
    },
  };
}

function seedSocketFixture(opened: ReturnType<typeof openPipeJournalFiles>): void {
  opened.journal.append(
    { kind: "process", event: "started", pid: PID, parentPid: null, command: "worker", coverage: "complete" },
    { child: 1, at: TIME_10 },
  );
  opened.journal.append(
    {
      kind: "fact",
      catalogRev: 1,
      generation: 1,
      fact: "turn.opened",
      evidence: "protocol",
      entity: "turn-9",
      entityKind: "turn",
      status: "opened",
      payload: {},
    },
    { child: 1, at: TIME_20 },
  );
  opened.journal.append({ kind: "output", descriptor: "stdout", text: "mid\n" }, { child: 1, at: TIME_30 });
}

test("Pipe Stream v2 socket serves range, snapshot+tail, ack, and preserves journal after close", async () => {
  const root = realpathSync(mkdtempSync("/tmp/pipe-v2-sock-"));
  const dir = `${root}/run`;
  const opened = openPipeJournalFiles({ directory: dir, source: "src-sock-1" });
  const server = openPipeStreamV2Socket({ directory: dir, journal: opened.journal });
  try {
    expect(lstatSync(server.socketPath).mode % MODE_MASK).toBe(PRIVATE_SOCKET_MODE);
    seedSocketFixture(opened);

    using rangeClient = await connectV2(server.socketPath, { mode: "range", fromSeq: 1, toSeq: SEQ_TWO });
    expect((await rangeClient.restLines()).map((line) => parseFrame(line).seq)).toEqual([1, SEQ_TWO]);

    using snapClient = await connectV2(server.socketPath, { mode: "snapshot", seq: SEQ_TWO });
    const snapHead = await snapClient.readLines(SEQ_TWO);
    const snapMessage: SnapEnvelope = JSON.parse(snapHead[0] ?? "{}");
    expect(snapMessage.kind).toBe("snapshot");
    expect(snapMessage.snapshot.atSeq).toBe(SEQ_TWO);
    expect(snapMessage.snapshot.turns.map((turn) => turn.id)).toEqual(["turn-9"]);
    expect(parseFrame(snapHead[1]).seq).toBe(SEQ_THREE);

    using ackClient = await connectV2(server.socketPath, {
      mode: "ack",
      consumer: "workflow",
      seq: SEQ_THREE,
    });
    const ackReply: AckEnvelope = JSON.parse((await ackClient.restLines())[0] ?? "{}");
    expect(ackReply.kind).toBe("ack");
    expect(ackReply.watermark.ackSeq).toBe(SEQ_THREE);

    opened.journal.append(
      { kind: "output", descriptor: "stdout", text: "live\n" },
      { child: 1, at: TIME_40 },
    );
    opened.journal.seal(0, { at: TIME_50 });
    server.close();
    await server.drained;

    expect((await snapClient.restLines()).map((line) => parseFrame(line).seq)).toEqual([SEQ_FOUR, SEQ_FIVE]);
    expect(existsSync(server.socketPath)).toBe(false);
    opened.close();
    const post = openPipeJournalReader(dir);
    expect(post.reader.after(0).map((frame) => frame.seq)).toEqual([
      1,
      SEQ_TWO,
      SEQ_THREE,
      SEQ_FOUR,
      SEQ_FIVE,
    ]);
    expect(post.reader.watermarkOf("workflow")?.ackSeq).toBe(SEQ_THREE);
  } finally {
    server.close();
    opened.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pipe Stream v2 socket accepts more than 16 concurrent live readers without capping", async () => {
  const root = realpathSync(mkdtempSync("/tmp/pipe-v2-many-"));
  const dir = `${root}/run`;
  const opened = openPipeJournalFiles({ directory: dir, source: "src-sock-many" });
  const server = openPipeStreamV2Socket({ directory: dir, journal: opened.journal });
  try {
    seedSocketFixture(opened);
    using stack = new DisposableStack();
    const many: SocketClient[] = [];
    for (let index = 0; index < CONCURRENT_READERS; index += 1) {
      many.push(stack.use(await connectV2(server.socketPath, { mode: "after", cursorSeq: SEQ_TWO })));
      expect(parseFrame((await many.at(-1)?.readLines(1))?.[0]).seq).toBe(SEQ_THREE);
    }
    opened.journal.append(
      { kind: "output", descriptor: "stdout", text: "live\n" },
      { child: 1, at: TIME_40 },
    );
    opened.journal.seal(0, { at: TIME_50 });
    server.close();
    await server.drained;
    for (const peer of many) {
      expect((await peer.restLines()).map((line) => parseFrame(line).seq)).toEqual([SEQ_FOUR, SEQ_FIVE]);
    }
  } finally {
    server.close();
    opened.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pipe Stream v2 socket cuts off a stalled slow reader while a fast sibling continues, then resumes from cursor", async () => {
  const root = realpathSync(mkdtempSync("/tmp/pipe-v2-slow-"));
  const dir = `${root}/run`;
  const opened = openPipeJournalFiles({ directory: dir, source: "src-slow" });
  const server = openPipeStreamV2Socket({
    directory: dir,
    journal: opened.journal,
    maxPendingBytes: SMALL_PENDING_BYTES,
    maxPendingChunks: SMALL_PENDING_CHUNKS,
  });
  try {
    opened.journal.append({ kind: "output", descriptor: "stdout", text: "init\n" }, { child: 1, at: 1 });
    using slow = await connectV2(server.socketPath, { mode: "after", cursorSeq: 0 });
    using fast = await connectV2(server.socketPath, { mode: "after", cursorSeq: 0 });
    expect(parseFrame((await slow.readLines(1))[0]).seq).toBe(1);
    expect(parseFrame((await fast.readLines(1))[0]).seq).toBe(1);

    slow.socket.pause();
    const bigText = `${"X".repeat(CHUNK_CHARS)}\n`;
    for (let seq = SEQ_TWO; seq <= FLOOD_COUNT + 1; seq += 1) {
      opened.journal.append({ kind: "output", descriptor: "stdout", text: bigText }, { child: 1, at: seq });
      expect(parseFrame((await fast.readLines(1))[0]).seq).toBe(seq);
    }

    slow.socket.resume();
    const slowBeforeCut = (await slow.restLines()).map((line) => parseFrame(line));
    expect(slowBeforeCut.length).toBeLessThan(FLOOD_COUNT);
    const lastSlowSeq = slowBeforeCut.at(-1)?.seq ?? 1;

    using resumed = await connectV2(server.socketPath, { mode: "after", cursorSeq: lastSlowSeq });
    const caughtUp = (await resumed.readLines(FLOOD_COUNT + 1 - lastSlowSeq)).map((line) => parseFrame(line));
    opened.journal.seal(0, { at: FLOOD_COUNT + SEQ_TWO });
    server.close();
    await server.drained;

    const resumedTail = (await resumed.restLines()).map((line) => parseFrame(line));
    const allSlowSeqs = [
      1,
      ...slowBeforeCut.map((frame) => frame.seq),
      ...caughtUp.map((frame) => frame.seq),
      ...resumedTail.map((frame) => frame.seq),
    ];
    expect(allSlowSeqs).toEqual(Array.from({ length: FLOOD_COUNT + SEQ_TWO }, (_, index) => index + 1));
    expect((await fast.restLines()).map((line) => parseFrame(line).kind)).toEqual(["closed"]);
  } finally {
    server.close();
    opened.close();
    rmSync(root, { recursive: true, force: true });
  }
});
