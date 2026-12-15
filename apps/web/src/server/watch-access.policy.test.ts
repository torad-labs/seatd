import { describe, expect, test } from "bun:test";
import { canForwardWebFrame } from "./watch-access.policy.ts";

describe("watch access", () => {
  test("allows terminal observations, raw watch included", () => {
    for (const verb of [
      "list",
      "status",
      "capture",
      "readScreen",
      "alive",
      "subscribe",
      "watch",
      "sessionInspect",
      "workspaceList",
      "workspaceGet",
    ]) {
      expect(canForwardWebFrame({ verb, args: { seat: "alpha" } }, "watch")).toBe(true);
    }
    expect(
      canForwardWebFrame(
        { verb: "watchResize", args: { seat: "alpha", cols: 400, rows: 200, viewport: false } },
        "watch",
      ),
    ).toBe(true);
  });

  test("refuses canonical changes, token minting, lifecycle, messaging and unknown verbs", () => {
    for (const verb of [
      "write",
      "submit",
      "resize",
      "spawn",
      "stop",
      "sendMessage",
      "attach_token_mint",
      "futureVerb",
      "sessionBind",
      "sessionClear",
      "workspaceCreate",
      "workspaceEdit",
      "workspaceDelete",
    ]) {
      expect(canForwardWebFrame({ verb, args: { seat: "alpha" } }, "watch")).toBe(false);
    }
    expect(
      canForwardWebFrame(
        { verb: "attach", args: { seat: "alpha", viewport: { cols: 400, rows: 200 } } },
        "watch",
      ),
    ).toBe(false);
  });
});

describe("watch access to attach", () => {
  test("refuses raw attach, which no watch client needs and whose effects belong to the daemon", () => {
    expect(canForwardWebFrame({ verb: "attach", args: { seat: "alpha" } }, "watch")).toBe(false);
    expect(canForwardWebFrame({ verb: "attach", args: { seat: "alpha", viewport: null } }, "watch")).toBe(
      false,
    );
    expect(canForwardWebFrame({ verb: "attach", args: { seat: "alpha" } }, "control")).toBe(true);
  });
});

describe("control access", () => {
  test("a browser grant never gives access to local supervision", () => {
    for (const verb of [
      "attemptLeases",
      "taskSignals",
      "fleet",
      "fleetMeter",
      "spawnIsolated",
      "isolationStatus",
      "isolationReconcile",
    ]) {
      expect(canForwardWebFrame({ verb }, "control")).toBe(false);
      expect(canForwardWebFrame({ verb }, "watch")).toBe(false);
    }
  });
  test("leaves control verbs to daemon roles and refuses browser-supplied daemon tokens", () => {
    expect(canForwardWebFrame({ verb: "write", args: { seat: "alpha", data: "hi" } }, "control")).toBe(true);
    expect(canForwardWebFrame({ token: "not-a-daemon-credential" }, "control")).toBe(false);
    expect(canForwardWebFrame({ token: "not-a-daemon-credential", verb: "write" }, "control")).toBe(false);
    expect(canForwardWebFrame(["write"], "control")).toBe(false);
  });
});
