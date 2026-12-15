import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { openPipeEventServer } from "./pipe-events.adapter.ts";

const STARTED = '{"kind":"started","child":1,"pid":42}\n';
const BACKLOG_LINE_LENGTH = 16_384;
const BACKLOG_LINE = `${"A".repeat(BACKLOG_LINE_LENGTH - 1)}\n`;
// 240 KiB: under the 256 KiB pending bound, so the reader stays connected, and more than a Unix
// socket takes by default on Linux or macOS, so some of it is still queued when the server closes.
const BACKLOG_LINES = 15;
const SHORT_LINE = "1234567\n";
// 160 KB in all: under the byte bound whatever the kernel takes, and far over the 1,024-line bound.
const SHORT_LINES = 20_000;

interface World extends Disposable {
  readonly path: string;
  readonly server: ReturnType<typeof openPipeEventServer>;
}

function world(): World {
  const root = realpathSync(mkdtempSync("/tmp/pipe-bounds-"));
  const server = openPipeEventServer(`${root}/run`);
  return {
    path: `${root}/run/events.sock`,
    server,
    [Symbol.dispose](): void {
      server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

interface Reader extends Disposable {
  readonly socket: Bun.Socket;
  readonly accepted: Promise<void>;
  readonly closed: Promise<void>;
  received(): number;
}

async function connect(path: string): Promise<Reader> {
  const accepted = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let count = 0;
  const socket = await Bun.connect({
    unix: path,
    socket: {
      data(_peer: Bun.Socket, chunk: Uint8Array): void {
        count += chunk.byteLength;
        accepted.resolve();
      },
      close(): void {
        closed.resolve();
      },
      error(peer: Bun.Socket): void {
        peer.terminate();
      },
    },
  });
  return {
    socket,
    accepted: accepted.promise,
    closed: closed.promise,
    received: (): number => count,
    [Symbol.dispose](): void {
      socket.terminate();
    },
  };
}

test("a reader that never reads cannot hold the launcher's exit past the final flush", async () => {
  using scene = world();
  scene.server.publish(STARTED);
  using stalled = await connect(scene.path);
  await stalled.accepted;
  stalled.socket.pause();
  for (let index = 0; index < BACKLOG_LINES; index += 1) {
    scene.server.publish(BACKLOG_LINE);
  }
  scene.server.close();
  // The reader is still paused here. Without the deadline this would never resolve.
  await scene.server.drained;
  stalled.socket.resume();
  await stalled.closed;
  // Less than everything: the deadline gave up on what was still queued.
  expect(stalled.received()).toBeLessThan(STARTED.length + BACKLOG_LINES * BACKLOG_LINE_LENGTH);
});

test("a reader more than 1,024 lines behind is disconnected while under the byte bound", async () => {
  using scene = world();
  scene.server.publish(STARTED);
  using stalled = await connect(scene.path);
  await stalled.accepted;
  stalled.socket.pause();
  for (let index = 0; index < SHORT_LINES; index += 1) {
    scene.server.publish(SHORT_LINE);
  }
  stalled.socket.resume();
  // The server is still open, so only a bound can have ended this connection.
  await stalled.closed;
  expect(stalled.received()).toBeLessThan(STARTED.length + SHORT_LINES * SHORT_LINE.length);
  using fresh = await connect(scene.path);
  await fresh.accepted;
  expect(fresh.received()).toBePositive();
});
