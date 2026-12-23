import { expect, test } from "bun:test";
import { BrowserMouseGeometry } from "./browser-mouse-geometry.policy.ts";

test("only a paint for the latest acknowledged grid can release mouse forwarding across successive reflows", () => {
  const geometry = new BrowserMouseGeometry();
  geometry.prepareReply()();
  const initial = geometry.paintGeneration;
  geometry.completePaint(initial);
  expect(geometry.canForward).toBe(true);

  geometry.invalidate();
  expect(geometry.canForward).toBe(false);
  const pending = geometry.prepareReply();
  geometry.completePaint(geometry.paintGeneration);
  expect(geometry.canForward).toBe(false);
  geometry.invalidate();
  pending();
  const intermediate = geometry.paintGeneration;
  geometry.completePaint(intermediate);
  expect(geometry.canForward).toBe(false);

  geometry.prepareReply()();
  expect(geometry.canForward).toBe(false);
  geometry.completePaint(initial);
  geometry.completePaint(intermediate);
  expect(geometry.canForward).toBe(false);
  geometry.completePaint(geometry.paintGeneration);
  expect(geometry.canForward).toBe(true);
});
