import { describe, expect, test } from "bun:test";
import { createDaemonServerMemory } from "#features/daemon/daemon-server.memory.ts";
import { serverAwaitingBlocks } from "./server-awaiting-blocks.ts";

/** Microtask turns enough for a close that is not held to finish. */
const SETTLE_TURNS = 20;

async function settle(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

describe("the server the daemon holds", () => {
  test("the shutdown's close leaves the socket open until the blocks' work in flight settles", async () => {
    const inner = createDaemonServerMemory();
    const blocks = Promise.withResolvers<void>();
    const server = serverAwaitingBlocks(inner, { settled: (): Promise<void> => blocks.promise });

    const closing = server.close();
    await settle();
    expect(inner.isClosed()).toBe(false);

    blocks.resolve();
    await closing;
    expect(inner.isClosed()).toBe(true);
  });

  test("the quiesce waits for a verb in flight and for the blocks' work alike", async () => {
    const inner = createDaemonServerMemory();
    const blocks = Promise.withResolvers<void>();
    const server = serverAwaitingBlocks(inner, { settled: (): Promise<void> => blocks.promise });
    const finishVerb = inner.beginVerb();
    let isSettled = false;

    const waiting = server.inFlightSettled().then((): void => {
      isSettled = true;
    });
    finishVerb();
    await settle();
    expect(isSettled).toBe(false);

    blocks.resolve();
    await waiting;
    expect(isSettled).toBe(true);
  });
});
