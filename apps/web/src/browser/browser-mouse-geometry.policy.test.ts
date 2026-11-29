import { expect, test } from "bun:test";
import { BrowserMouseGeometry } from "./browser-mouse-geometry.policy.ts";

test("an older queued paint cannot release local reflow invalidation after the new grid is acknowledged", () => {
  const geometry = new BrowserMouseGeometry();
  geometry.prepareReply()();
  const olderPaint = geometry.paintGeneration;
  geometry.completePaint(olderPaint);
  expect(geometry.canForward).toBe(true);
  geometry.invalidate();
  expect(geometry.canForward).toBe(false);
  geometry.prepareReply()();
  geometry.completePaint(olderPaint);
  expect(geometry.canForward).toBe(false);
  geometry.completePaint(geometry.paintGeneration);
  expect(geometry.canForward).toBe(true);
});

test("an old-grid paint arriving during the resize request cannot restore mouse forwarding", () => {
  const geometry = new BrowserMouseGeometry();
  geometry.prepareReply()();
  geometry.invalidate();
  geometry.completePaint(geometry.paintGeneration);
  expect(geometry.canForward).toBe(false);
  geometry.prepareReply()();
  expect(geometry.canForward).toBe(false);
  geometry.completePaint(geometry.paintGeneration);
  expect(geometry.canForward).toBe(true);
});

test("two local reflows reject the intermediate acknowledgement and paint", () => {
  const geometry = new BrowserMouseGeometry();
  geometry.invalidate();
  const intermediateReply = geometry.prepareReply();
  geometry.invalidate();
  intermediateReply();
  geometry.completePaint(geometry.paintGeneration);
  expect(geometry.canForward).toBe(false);
  geometry.prepareReply()();
  geometry.completePaint(geometry.paintGeneration);
  expect(geometry.canForward).toBe(true);
});
