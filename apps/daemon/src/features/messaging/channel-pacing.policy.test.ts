import { expect, test } from "bun:test";
import { createChannelPacer } from "./channel-pacing.policy.ts";

const INTERVAL_MS = 2000;
const DUPLICATE_MS = 30_000;
const START_MS = 1000;
const limits: { readonly minIntervalMs: number; readonly duplicateWindowMs: number } = {
  minIntervalMs: INTERVAL_MS,
  duplicateWindowMs: DUPLICATE_MS,
};
test("cold start, bursts and duplicates respect their windows without spending a refused reservation", () => {
  const pacer = createChannelPacer(START_MS);
  const first = START_MS + DUPLICATE_MS;
  const second = first + INTERVAL_MS;
  expect(pacer.warmAt(limits)).toBe(first);
  expect(pacer.reserve("session", "one", { now: first, limits })).toBe(first);
  expect(pacer.reserve("session", "two", { now: second - 1, limits })).toBe(second);
  expect(pacer.reserve("session", "two", { now: second, limits })).toBe(second);
  expect(pacer.reserve("session", "two", { now: second + INTERVAL_MS, limits })).toBe(second + DUPLICATE_MS);
  expect(pacer.reserve("session", "two", { now: second + DUPLICATE_MS - 1, limits })).toBe(
    second + DUPLICATE_MS,
  );
  expect(pacer.reserve("session", "two", { now: second + DUPLICATE_MS, limits })).toBe(second + DUPLICATE_MS);
  expect(pacer.reserve("neighbor", "two", { now: second + DUPLICATE_MS, limits })).toBe(
    second + DUPLICATE_MS,
  );
});
test("quiet windows begin after transcript receipt, not before a delayed connection", () => {
  const pacer = createChannelPacer(0);
  const first = DUPLICATE_MS;
  expect(pacer.reserve("session", "same body", { now: first, limits })).toBe(first);
  const receipt = { text: "same body", at: first + START_MS };
  expect(pacer.reserve("session", "same body", { now: first + DUPLICATE_MS, limits, receipt })).toBe(
    receipt.at + DUPLICATE_MS,
  );
  expect(pacer.reserve("session", "same body", { now: receipt.at + DUPLICATE_MS, limits, receipt })).toBe(
    receipt.at + DUPLICATE_MS,
  );
});
test("proof that no bytes were sent releases only that unused reservation", () => {
  const pacer = createChannelPacer(0);
  expect(pacer.reserve("session", "body", { now: DUPLICATE_MS, limits })).toBe(DUPLICATE_MS);
  pacer.cancel("session", DUPLICATE_MS - 1);
  expect(pacer.reserve("session", "body", { now: DUPLICATE_MS, limits })).toBe(DUPLICATE_MS + DUPLICATE_MS);
  pacer.cancel("session", DUPLICATE_MS);
  expect(pacer.reserve("session", "body", { now: DUPLICATE_MS, limits })).toBe(DUPLICATE_MS);
});
test("reload uses current limits without resetting the last send or clock rollback", () => {
  const pacer = createChannelPacer(0);
  const slower = { ...limits, minIntervalMs: INTERVAL_MS * 2 };
  expect(pacer.reserve("session", "one", { now: DUPLICATE_MS, limits })).toBe(DUPLICATE_MS);
  expect(pacer.reserve("session", "two", { now: DUPLICATE_MS - 1, limits })).toBe(DUPLICATE_MS + INTERVAL_MS);
  expect(pacer.reserve("session", "two", { now: DUPLICATE_MS + INTERVAL_MS, limits: slower })).toBe(
    DUPLICATE_MS + slower.minIntervalMs,
  );
  expect(pacer.reserve("session", "two", { now: DUPLICATE_MS + slower.minIntervalMs, limits: slower })).toBe(
    DUPLICATE_MS + slower.minIntervalMs,
  );
});
