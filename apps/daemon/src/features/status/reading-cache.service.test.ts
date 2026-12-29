import { expect, test } from "bun:test";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createReadingCache } from "./reading-cache.service.ts";

/** Enough turns of the microtask queue for a finished read to reach every call waiting on it. */
const SETTLE_TURNS = 5;

async function settled(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

const TIMES = { freshMs: 1000, waitMs: 1500, expireMs: 10_000 };
const OLD_AGE_MS = 5000;

test("cold readers share a result; only the freshness boundary triggers a background refresh", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const initial = Promise.withResolvers<string>();
  const first = cache.read("one", { version: "1", read: () => initial.promise });
  const other = { version: "1", read: () => Promise.resolve("not shared") };
  const second = cache.read("one", other);
  const third = cache.read("one", other);
  initial.resolve("idle");
  expect(await Promise.all([first, second, third])).toEqual(["idle", "idle", "idle"]);

  clock.advance(TIMES.freshMs - 1);
  expect(await cache.read("one", other)).toBe("idle");
  await settled();
  expect(cache.newest("one", "1")).toEqual({ value: "idle" });
  clock.advance(1);
  const refresh = Promise.withResolvers<string>();
  expect(await cache.read("one", { version: "1", read: () => refresh.promise })).toBe("idle");
  refresh.resolve("working");
  await settled();
  expect(await cache.read("one", other)).toBe("working");
});

test("a list serves stale rows without waiting for a list or status refresh, then drops both at expiry", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const initial = { version: "1", read: () => Promise.resolve("idle") };
  expect(await cache.read("slow", initial)).toBe("idle");
  expect(await cache.read("slower", initial)).toBe("idle");
  clock.advance(OLD_AGE_MS);
  const pending = Promise.withResolvers<string>();
  const refresh = { version: "1", read: () => pending.promise };
  const status = cache.read("slow", { ...refresh, isNow: true });
  expect(await cache.read("slow", initial)).toBe("idle");
  expect(await cache.read("slower", refresh)).toBe("idle");
  clock.advance(TIMES.waitMs);
  expect(await status).toBe("idle");

  clock.advance(TIMES.expireMs - OLD_AGE_MS - TIMES.waitMs);
  expect(await cache.read("slow", initial)).toBeUndefined();
  expect(await cache.read("slower", initial)).toBeUndefined();
  pending.resolve("working");
  await settled();
  expect(cache.newest("slow", "1")).toEqual({ value: "working" });
  expect(cache.newest("slower", "1")).toEqual({ value: "working" });
});

test("one stalled read has one wait budget; later readers cannot restart it", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const stuck = Promise.withResolvers<string>();
  const first = cache.read("stuck", { version: "1", read: () => stuck.promise });
  const alternative = { version: "1", read: () => Promise.resolve("unexpected retry") };
  const pending = Symbol("pending");
  clock.advance(TIMES.waitMs - 1);
  await settled();
  expect(await Promise.race([first, pending])).toBe(pending);
  const second = cache.read("stuck", alternative);
  clock.advance(1);
  expect(await Promise.all([first, second])).toEqual([undefined, undefined]);
  clock.advance(1);
  expect(await cache.read("stuck", alternative)).toBeUndefined();
});

test("a replacement process cannot inherit its predecessor's reading, even when the new read fails", async () => {
  const cache = createReadingCache<string>({ clock: createManualClock(), times: TIMES });
  const previous = { version: "pid 1", read: () => Promise.resolve("working") };
  expect(await cache.read("one", previous)).toBe("working");
  const failing = (): Promise<string> => Promise.reject(new Error("unreadable"));
  expect(await cache.read("one", { version: "pid 2", read: failing })).toBeUndefined();
  expect(await cache.read("peer", { version: "pid 2", read: failing })).toBeUndefined();
  expect(await cache.read("peer", { version: "pid 2", read: previous.read })).toBe("working");
  expect(cache.newest("one", "pid 2")).toBeUndefined();
  expect(await cache.read("one", { version: "pid 2", read: () => Promise.resolve("idle") })).toBe("idle");
  expect(cache.newest("one", "pid 1")).toBeUndefined();
});

test("status bypasses a fresh result; a late replacement falls back without rolling back newer evidence", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const ask = { version: "1", read: () => Promise.resolve("idle") };
  expect(await cache.read("one", ask)).toBe("idle");
  const late = Promise.withResolvers<string>();
  const waiting = cache.read("one", { ...ask, isNow: true, read: () => late.promise });
  clock.advance(1);
  const now = cache.read("one", { ...ask, isNow: true, read: () => Promise.resolve("working") });
  expect(await now).toBe("working");
  expect(await cache.read("one", ask)).toBe("working");
  clock.advance(TIMES.waitMs - 1);
  expect(await waiting).toBe("working");
  late.resolve("stale");
  await settled();
  expect(cache.newest("one", "1")).toEqual({ value: "working" });
});

test("a replaced process's late reading never takes the place of its successor's", async () => {
  const clock = createManualClock();
  const cache = createReadingCache<string>({ clock, times: TIMES });
  const late = Promise.withResolvers<string>();
  const previous = cache.read("one", { version: "pid 1", read: () => late.promise });
  clock.advance(1);
  expect(await cache.read("one", { version: "pid 2", read: () => Promise.resolve("idle") })).toBe("idle");
  late.resolve("working");
  expect(await previous).toBe("working");
  expect(cache.newest("one", "pid 2")).toEqual({ value: "idle" });
});
