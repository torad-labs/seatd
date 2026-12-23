import { expect, test } from "bun:test";
import { canNamePeerSocket, peerRecordFields } from "./acp-peer-record.policy.ts";

/*
 * What the session record tells a peer about the socket this bridge serves. Splice's `splice peer` and a Claude Code
 * session's own messaging find the session by this record and nothing else, so naming the socket is what makes a
 * seated Gemini session reachable. seatd's own daemon reads the same record: it must keep its own messages on the
 * seat's pipe input, where it stamps the sender's verified identity and counts the seat's one outstanding message. A
 * daemon from before that route rule would take the socket instead, so a launcher under such a daemon tells the
 * bridge nothing and the record stays as it was (37-splice-bundled-seatd.md section 8).
 */

const SEAT = "seatd-dev-desktop";
/** A seat's environment as the daemon sets it, under both names. */
const SEATED = Object.fromEntries([
  ["SEATD_SEAT", SEAT],
  ["TORAD_SEAT", SEAT],
]);
const UNSEATED = Object.fromEntries([["HOME", "/home/user"]]);
const SOCKET = "/run/user/1000/cc-socks/41.sock";
const NAMED_AT = 1_795_975_081_138;

test.each([
  ["an unseated session explicitly named by the launcher", { mode: "on", env: UNSEATED }],
  ["a session no daemon holds", { mode: undefined, env: UNSEATED }],
  ["a seat whose launcher says its daemon routes by the record", { mode: "on", env: SEATED }],
] as const)("the record of %s names the socket a peer must find", (_what, given) => {
  expect(canNamePeerSocket(given)).toBe(true);
});

test.each([
  // A bridge that only inherited a seat's name from the process that started it lands in this first row too:
  // nothing told it which daemon reads its record, so it says no more than one under a daemon from before the rule.
  ["a seat whose launcher says nothing", { mode: undefined, env: SEATED }],
  // The launcher's host-session check counts a seat under its former name alone as a seat, and so does this one.
  [
    "a seat named by its former name alone",
    { mode: undefined, env: Object.fromEntries([["TORAD_SEAT", SEAT]]) },
  ],
  [
    "a seat named by its seatd name alone",
    { mode: undefined, env: Object.fromEntries([["SEATD_SEAT", SEAT]]) },
  ],
  ["a seat whose launcher keeps the socket out of the record", { mode: "off", env: SEATED }],
  ["a session no daemon holds, kept out of the record by hand", { mode: "off", env: UNSEATED }],
] as const)("the record of %s names no socket", (_what, given) => {
  expect(canNamePeerSocket(given)).toBe(false);
});

test("a peer name is published with its socket and timestamp or not at all; process identity is independent", () => {
  const identity = { procStart: "32713329", pidDomain: "boot-1" };
  const named = { name: " qgre-lead ", since: NAMED_AT };
  const endpoint = { messagingSocketPath: SOCKET, peerProtocol: 1 };
  const reachable = { socketPath: SOCKET, ...identity };
  expect(peerRecordFields({ ...identity, socketPath: undefined, named })).toEqual(identity);
  expect(peerRecordFields(reachable)).toEqual({ ...identity, ...endpoint });
  expect(peerRecordFields({ ...reachable, named: { name: "   ", since: NAMED_AT } })).toEqual({
    ...identity,
    ...endpoint,
  });
  expect(peerRecordFields({ ...reachable, named: { name: undefined, since: NAMED_AT } })).toEqual({
    ...identity,
    ...endpoint,
  });
  expect(peerRecordFields({ socketPath: SOCKET, procStart: undefined, pidDomain: undefined, named })).toEqual(
    {
      ...endpoint,
      name: "qgre-lead",
      nameSince: NAMED_AT,
    },
  );
});
