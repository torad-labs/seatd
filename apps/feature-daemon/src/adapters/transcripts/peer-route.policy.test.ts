import { expect, test } from "bun:test";
import { peerRouteOf } from "./peer-route.policy.ts";

/*
 * Each session record is one route's and never both: the daemon reaches its own `seatd-pipe` bridge through the
 * seat's pipe input, where it stamps the message's verified origin, and any other program through the socket the
 * record names.
 */

/** What a record carries once its program serves Claude Code's peer socket. */
const SOCKET = { messagingSocketPath: "/run/user/1000/cc-socks/41.sock", peerProtocol: 1 };

// A session may publish one socket field before the other. Either is enough for native delivery,
// but neither may divert a seatd bridge from the pipe that authenticates its sender.
test("publishing either field changes every ordinary route to socket but cannot divert an authenticated seatd bridge", () => {
  const terminal = { entrypoint: "cli", bridge: "another-bridge" };
  const sdk = { entrypoint: "sdk-cli" };
  const desktop = { entrypoint: "claude-desktop", bridge: "another-bridge" };
  const records = [terminal, {}, sdk, desktop];
  expect(records.map(peerRouteOf)).toEqual([undefined, undefined, "pipe", "pipe"]);
  const bridges = records.map((record) => ({ ...record, bridge: "seatd-pipe" }));
  expect(bridges.map(peerRouteOf)).toEqual(["pipe", "pipe", "pipe", "pipe"]);
  for (const published of [
    { peerProtocol: SOCKET.peerProtocol },
    { messagingSocketPath: SOCKET.messagingSocketPath },
    SOCKET,
  ]) {
    const routes = (row: Readonly<Record<string, unknown>>): ReturnType<typeof peerRouteOf> =>
      peerRouteOf({ ...row, ...published });
    expect(new Set(records.map(routes))).toEqual(new Set(["socket"]));
    expect(new Set(bridges.map(routes))).toEqual(new Set(["pipe"]));
  }
});
