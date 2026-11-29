import { expect, test } from "bun:test";
import { createChannelPacer } from "./channel-pacing.policy.ts";

const INTERVAL_MS = 2000;
const DUPLICATE_MS = 30_000;
const START_MS = 1000;
const limits: { readonly minIntervalMs: number; readonly duplicateWindowMs: number } = {
  minIntervalMs: INTERVAL_MS,
  duplicateWindowMs: DUPLICATE_MS,
};
test("cold start waits out an unknown previous daemon's duplicate window", () => {
  const pacer = createChannelPacer(START_MS);
  expect(pacer.reserve("session", "message", { now: START_MS + DUPLICATE_MS - 1, limits })).toBe(false);
  expect(pacer.reserve("session", "message", { now: START_MS + DUPLICATE_MS, limits })).toBe(true);
});
test("bursts and consecutive duplicates wait without spending another reservation", () => {
  const pacer = createChannelPacer(0);
  const first = DUPLICATE_MS;
  const second = first + INTERVAL_MS;
  expect(pacer.reserve("session", "one", { now: first, limits })).toBe(true);
  expect(pacer.reserve("session", "two", { now: second - 1, limits })).toBe(false);
  expect(pacer.reserve("session", "two", { now: second, limits })).toBe(true);
  expect(pacer.reserve("session", "two", { now: second + INTERVAL_MS, limits })).toBe(false);
  expect(pacer.reserve("session", "two", { now: second + DUPLICATE_MS - 1, limits })).toBe(false);
  expect(pacer.reserve("session", "two", { now: second + DUPLICATE_MS, limits })).toBe(true);
  expect(pacer.reserve("neighbor", "two", { now: second + DUPLICATE_MS, limits })).toBe(true);
});
test("quiet windows begin after transcript receipt, not before a delayed connection", () => {
  const pacer = createChannelPacer(0);
  const first = DUPLICATE_MS;
  expect(pacer.reserve("session", "same body", { now: first, limits })).toBe(true);
  const receipt = { text: "same body", at: first + START_MS };
  expect(pacer.reserve("session", "same body", { now: first + DUPLICATE_MS, limits, receipt })).toBe(false);
  expect(pacer.reserve("session", "same body", { now: receipt.at + DUPLICATE_MS, limits, receipt })).toBe(
    true,
  );
});
test("proof that no bytes were sent releases only that unused reservation", () => {
  const pacer = createChannelPacer(0);
  expect(pacer.reserve("session", "body", { now: DUPLICATE_MS, limits })).toBe(true);
  pacer.cancel("session", DUPLICATE_MS - 1);
  expect(pacer.reserve("session", "body", { now: DUPLICATE_MS, limits })).toBe(false);
  pacer.cancel("session", DUPLICATE_MS);
  expect(pacer.reserve("session", "body", { now: DUPLICATE_MS, limits })).toBe(true);
});
test("reload uses current limits without resetting the last send or clock rollback", () => {
  const pacer = createChannelPacer(0);
  const slower = { ...limits, minIntervalMs: INTERVAL_MS * 2 };
  expect(pacer.reserve("session", "one", { now: DUPLICATE_MS, limits })).toBe(true);
  expect(pacer.reserve("session", "two", { now: DUPLICATE_MS - 1, limits })).toBe(false);
  expect(pacer.reserve("session", "two", { now: DUPLICATE_MS + INTERVAL_MS, limits: slower })).toBe(false);
  expect(pacer.reserve("session", "two", { now: DUPLICATE_MS + slower.minIntervalMs, limits: slower })).toBe(
    true,
  );
});
