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

test("the fields a peer reads are the socket's path and the protocol it speaks, or neither", () => {
  expect(peerRecordFields({ socketPath: SOCKET, procStart: "32713329", pidDomain: "boot-1" })).toEqual({
    messagingSocketPath: SOCKET,
    peerProtocol: 1,
    procStart: "32713329",
    pidDomain: "boot-1",
  });
  expect(peerRecordFields({ socketPath: undefined, procStart: "32713329", pidDomain: "boot-1" })).toEqual({
    procStart: "32713329",
    pidDomain: "boot-1",
  });
});

test("a record that names a socket carries the name peers address the session by", () => {
  const named = { name: "qgre-lead", since: NAMED_AT };
  expect(peerRecordFields({ socketPath: SOCKET, procStart: undefined, pidDomain: undefined, named })).toEqual(
    {
      messagingSocketPath: SOCKET,
      peerProtocol: 1,
      name: "qgre-lead",
      nameSince: NAMED_AT,
    },
  );
});

test.each([
  ["no socket to reach it at", { socketPath: undefined, name: "qgre-lead" }],
  ["no name", { socketPath: SOCKET, name: undefined }],
  ["a blank name", { socketPath: SOCKET, name: "  " }],
] as const)("a record with %s carries no name", (_what, given) => {
  const fields = peerRecordFields({
    socketPath: given.socketPath,
    procStart: undefined,
    pidDomain: undefined,
    named: { name: given.name, since: NAMED_AT },
  });
  expect(fields.name).toBeUndefined();
  expect(fields.nameSince).toBeUndefined();
});
