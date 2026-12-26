import { expect, test } from "bun:test";
import { capturePeer } from "./control-peer.ts";
import { parseProcessStart } from "./process-start.ts";
import type { SocketPeer } from "./socket-peer.port.ts";

const start = parseProcessStart("1");
if (start === undefined) {
  throw new Error("expected a process start");
}
const live = { kind: "live", identity: { pid: 1, start, parent: 0, terminal: 0 } } as const;
const numeric = { kind: "numeric", pid: 1, observedStart: start, isUnsupported: true } as const;

test("a stable observation on an older kernel is marked numeric, never presented as live", () => {
  const peer = capturePeer({ fd: 1 }, () => numeric);
  expect(peer()).toEqual({ pid: 1, start, numeric: true });
  expect(peer()).toEqual({ pid: 1, start, numeric: true });
});

test("unknown, exited and unpinned peers do not gain control after a failed inspection", () => {
  const failed: SocketPeer[] = [
    { kind: "unknown" },
    { kind: "exited", pid: 1 },
    { kind: "numeric", pid: 1 },
    { ...numeric, isUnsupported: false },
  ];
  for (const current of failed) {
    expect(capturePeer({ fd: 1 }, () => current)).toThrow();
  }
});

test("control cannot downgrade or change peer during authorization", () => {
  let current: SocketPeer = live;
  const pinned = capturePeer({ fd: 1 }, () => current);
  expect(pinned()).toEqual({ pid: 1, start });
  current = numeric;
  expect(pinned).toThrow();
  const legacy = capturePeer({ fd: 1 }, () => current);
  current = { ...numeric, pid: 2 };
  expect(legacy).toThrow();
  current = live;
  expect(legacy).toThrow();
});
