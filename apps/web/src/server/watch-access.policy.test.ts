import { expect, test } from "bun:test";
import { canForwardWebFrame } from "./watch-access.policy.ts";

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
