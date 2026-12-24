import { expect, test } from "bun:test";
import { createDaemonServerMemory } from "#features/daemon/daemon-server.memory.ts";
import { serverAwaitingBlocks } from "./server-awaiting-blocks.ts";

/** Microtask turns enough for a close that is not held to finish. */
const SETTLE_TURNS = 20;

async function settle(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

test("shutdown keeps the socket open and quiesce pending while blocks still have work after the last verb", async () => {
  const inner = createDaemonServerMemory();
  const blocks = Promise.withResolvers<void>();
  const server = serverAwaitingBlocks(inner, { settled: (): Promise<void> => blocks.promise });
  const finishVerb = inner.beginVerb();
  let isSettled = false;

  const waiting = server.inFlightSettled().then((): void => {
    isSettled = true;
  });
  finishVerb();
  const closing = server.close();
  await settle();
  expect(inner.isClosed()).toBe(false);
  expect(isSettled).toBe(false);

  blocks.resolve();
  await Promise.all([waiting, closing]);
  expect(inner.isClosed()).toBe(true);
  expect(isSettled).toBe(true);
});
