import { expect, test } from "bun:test";
import { createSocketLeaseMemory } from "./socket-lease.memory.ts";

test("only a stale socket can be reclaimed, and a late release cannot evict its new holder", async () => {
  const host = createSocketLeaseMemory();
  const path = "/world/seatd.sock";
  const stop = host.place(path, "listening");
  expect(await host.acquire(path)).toMatchObject({ ok: false, error: { reason: "livePeer" } });
  expect(host.fileAt(path)).toBe("listening");
  stop();
  const first = await host.acquire(path);
  if (!first.ok) {
    throw new Error(first.error.detail);
  }
  expect(host.fileAt(path)).toBeUndefined();
  await first.value[Symbol.asyncDispose]();

  host.place(path, "stale");
  const next = await host.acquire(path);
  if (!next.ok) {
    throw new Error(next.error.detail);
  }
  expect(host.fileAt(path)).toBeUndefined();
  await first.value[Symbol.asyncDispose]();
  expect(await host.acquire(path)).toMatchObject({ ok: false, error: { reason: "held" } });
  await next.value[Symbol.asyncDispose]();
});
