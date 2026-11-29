import { expect, test } from "bun:test";
import { peerRouteOf } from "./peer-route.policy.ts";

/*
 * Each session record is one route's and never both: the daemon reaches its own `seatd-pipe` bridge through the
 * seat's pipe input, where it stamps the message's verified origin, and any other program through the socket the
 * record names.
 */

/** What a record carries once its program serves Claude Code's peer socket. */
const SOCKET = { messagingSocketPath: "/run/user/1000/cc-socks/41.sock", peerProtocol: 1 };

test.each([
  // A bridge from before the socket was advertised when seated: its record names none, and it still takes the
  // pipe route, so a daemon with this change reaches a bridge from before it.
  ["a seated bridge from before this change, whose record names no socket", { bridge: "seatd-pipe" }],
  ["the bridge's record that names its socket for other senders", { bridge: "seatd-pipe", ...SOCKET }],
  [
    "the bridge's record under Desktop's entrypoint",
    { bridge: "seatd-pipe", entrypoint: "claude-desktop", ...SOCKET },
  ],
  ["a socketless session Claude Desktop drives", { entrypoint: "claude-desktop" }],
  ["a socketless session the SDK drives", { entrypoint: "sdk-cli" }],
  // Some other program's mark says nothing about this bridge, so Desktop's entrypoint decides, as it did before
  // the mark was read at all.
  [
    "a socketless Desktop session another bridge marks as its own",
    { bridge: "another-bridge", entrypoint: "claude-desktop" },
  ],
])("%s is reached through the seat's pipe input", (_what, record) => {
  expect(peerRouteOf(record)).toBe("pipe");
});

test.each([
  ["Claude Code under Desktop that serves its socket", { entrypoint: "claude-desktop", ...SOCKET }],
  ["Claude Code the SDK drives that serves its socket", { entrypoint: "sdk-cli", ...SOCKET }],
  ["a record that names a socket and no entrypoint", SOCKET],
  ["a record that names only a protocol", { entrypoint: "claude-desktop", peerProtocol: 1 }],
  ["a record that names only a socket path", { entrypoint: "sdk-cli", messagingSocketPath: "/tmp/s.sock" }],
  ["a socket another bridge marks as its own", { bridge: "another-bridge", ...SOCKET }],
])("%s is reached through its socket", (_what, record) => {
  expect(peerRouteOf(record)).toBe("socket");
});

test.each([
  ["a terminal session still booting, with no socket yet", { entrypoint: "cli" }],
  ["a record that names no program at all", {}],
  ["a record marked as some other bridge's", { bridge: "another-bridge" }],
])("%s has no route", (_what, record) => {
  expect(peerRouteOf(record)).toBeUndefined();
});
