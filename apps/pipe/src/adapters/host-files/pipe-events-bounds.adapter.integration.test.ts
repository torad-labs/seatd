import { expect, test } from "bun:test";
import { fixture, observe, STARTED } from "./_pipe-events-scene.ts";

const BACKLOG_LINE_LENGTH = 16_384;
const BACKLOG_LINE = `${"A".repeat(BACKLOG_LINE_LENGTH - 1)}\n`;
// 240 KiB: under the 256 KiB pending bound, so the reader stays connected, and more than a Unix
// socket takes by default on Linux or macOS, so some of it is still queued when the server closes.
const BACKLOG_LINES = 15;
const SHORT_LINE = "1234567\n";
// 160 KB in all: under the byte bound whatever the kernel takes, and far over the 1,024-line bound.
const SHORT_LINES = 20_000;

test("a reader that never reads cannot hold the launcher's exit past the final flush", async () => {
  using scene = fixture();
  scene.server.publish(STARTED);
  using stalled = await observe(scene.path);
  expect(await stalled.read(STARTED.length)).toBe(STARTED);
  stalled.socket.pause();
  for (let index = 0; index < BACKLOG_LINES; index += 1) {
    scene.server.publish(BACKLOG_LINE);
  }
  scene.server.close();
  // The reader is still paused here. Without the deadline this would never resolve.
  await scene.server.drained;
  stalled.socket.resume();
  // Less than everything: the deadline gave up on what was still queued.
  expect((await stalled.rest()).length).toBeLessThan(BACKLOG_LINES * BACKLOG_LINE_LENGTH);
});

test("a reader more than 1,024 lines behind is disconnected while under the byte bound", async () => {
  using scene = fixture();
  scene.server.publish(STARTED);
  using stalled = await observe(scene.path);
  expect(await stalled.read(STARTED.length)).toBe(STARTED);
  stalled.socket.pause();
  for (let index = 0; index < SHORT_LINES; index += 1) {
    scene.server.publish(SHORT_LINE);
  }
  stalled.socket.resume();
  // The server is still open, so only a bound can have ended this connection.
  expect((await stalled.rest()).length).toBeLessThan(SHORT_LINES * SHORT_LINE.length);
  using fresh = await observe(scene.path);
  // Not empty, as a read also answers once the connection is closed.
  expect(await fresh.read(1)).not.toBe("");
});
