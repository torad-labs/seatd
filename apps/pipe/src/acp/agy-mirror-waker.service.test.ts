import { expect, test } from "bun:test";
import { createWaker } from "./agy-mirror-waker.service.ts";

/*
 * The watch loop's sleep: a change cuts it short, and a change that came while no sleep ran, as one during a pass,
 * ends the next sleep at once, so no change waits for the clock.
 */

const LONG_MS = 60_000;
const SHORT_MS = 20;

async function settlesWithin(sleeping: Promise<void>, ms: number): Promise<boolean> {
  const late = Bun.sleep(ms).then((): boolean => false);
  return await Promise.race([sleeping.then((): boolean => true), late]);
}

test("a change cuts a sleep short", async () => {
  const waker = createWaker();
  const sleeping = waker.sleep(LONG_MS);
  waker.wake();
  expect(await settlesWithin(sleeping, SHORT_MS)).toBe(true);
});

test("a change while no sleep runs ends the next sleep at once, and only that one", async () => {
  const waker = createWaker();
  waker.wake();
  waker.wake();
  expect(await settlesWithin(waker.sleep(LONG_MS), SHORT_MS)).toBe(true);
  const next = waker.sleep(LONG_MS);
  expect(await settlesWithin(next, SHORT_MS)).toBe(false);
  waker.stop();
  await next;
});

test("a sleep with no change ends on its clock", async () => {
  const waker = createWaker();
  expect(await settlesWithin(waker.sleep(1), SHORT_MS)).toBe(true);
});

test("stopping ends the sleep that runs and every later one", async () => {
  const waker = createWaker();
  const sleeping = waker.sleep(LONG_MS);
  waker.stop();
  expect(await settlesWithin(sleeping, SHORT_MS)).toBe(true);
  expect(await settlesWithin(waker.sleep(LONG_MS), SHORT_MS)).toBe(true);
});
