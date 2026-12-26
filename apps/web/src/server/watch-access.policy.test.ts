import { expect, test } from "bun:test";
import { canForwardWebFrame, webFrameRefusal } from "./watch-access.policy.ts";

// watch-access-answers exercises every verb in both grant modes. These frames vary the payload, not the name.
test("control grants input, never authentication; watch grants only scoped viewport changes", () => {
  const seat = "alpha";
  const size = { cols: 400, rows: 200 };
  expect(canForwardWebFrame({ verb: "watchResize", args: { seat, ...size, viewport: false } }, "watch")).toBe(
    true,
  );
  for (const args of [{ seat }, { seat, viewport: null }, { seat, viewport: size }]) {
    expect(canForwardWebFrame({ verb: "attach", args }, "watch")).toBe(false);
    expect(canForwardWebFrame({ verb: "attach", args }, "control")).toBe(true);
  }
  expect(canForwardWebFrame({ verb: "write", args: { seat, data: "hi" } }, "control")).toBe(true);
  expect(canForwardWebFrame({ token: "not-a-daemon-credential" }, "control")).toBe(false);
  expect(canForwardWebFrame({ token: "not-a-daemon-credential", verb: "write" }, "control")).toBe(false);
  expect(canForwardWebFrame(["write"], "control")).toBe(false);
});

test("a control grant can stop an output log but cannot choose a host destination", () => {
  const seat = "alpha";
  const path = "/tmp/browser.log";
  expect(canForwardWebFrame({ verb: "logOutput", args: { seat } }, "control")).toBe(true);
  expect(canForwardWebFrame({ verb: "logOutput", args: { seat, path } }, "control")).toBe(false);
  expect(canForwardWebFrame({ verb: "spawn", args: { seat, outputLog: path } }, "control")).toBe(false);
});

test("webFrameRefusal returns structured K2 howToGrant details for blocked web escalations", () => {
  expect(webFrameRefusal({ verb: "write", args: { seat: "alpha", data: "x" } }, "watch")).toMatchObject({
    heldRealm: "web:watch",
    requiredMode: "exclusive",
    target: "write",
    howToGrant: expect.stringContaining("control grant"),
  });
  expect(webFrameRefusal({ verb: "spawnIsolated", args: {} }, "control")).toMatchObject({
    heldRealm: "web:control",
    requiredMode: "host",
    target: "spawnIsolated",
    howToGrant: expect.stringContaining("Root Realm"),
  });
  expect(webFrameRefusal({ verb: "attemptLeases", args: {} }, "control")).toMatchObject({
    heldRealm: "web:control",
    requiredMode: "host",
    target: "attemptLeases",
  });
  expect(
    webFrameRefusal({ verb: "logOutput", args: { seat: "alpha", path: "/tmp/x.log" } }, "control"),
  ).toMatchObject({
    heldRealm: "web:control",
    requiredMode: "host",
    target: "/tmp/x.log",
    howToGrant: expect.stringContaining("Root Realm"),
  });
  expect(webFrameRefusal({ verb: "readScreen", args: { seat: "alpha" } }, "watch")).toBeUndefined();
});
