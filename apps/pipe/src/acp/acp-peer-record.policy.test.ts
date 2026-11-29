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
const SOCKET = "/run/user/1000/cc-socks/41.sock";

test.each([
  ["a session no daemon holds", { mode: undefined, seat: undefined }],
  ["a seat whose launcher says its daemon routes by the record", { mode: "on", seat: SEAT }],
] as const)("the record of %s names the socket a peer must find", (_what, given) => {
  expect(canNamePeerSocket(given)).toBe(true);
});

test.each([
  // A bridge that only inherited a seat's name from the process that started it lands in this first row too:
  // nothing told it which daemon reads its record, so it says no more than one under a daemon from before the rule.
  ["a seat whose launcher says nothing", { mode: undefined, seat: SEAT }],
  ["a seat whose launcher keeps the socket out of the record", { mode: "off", seat: SEAT }],
  ["a session no daemon holds, kept out of the record by hand", { mode: "off", seat: undefined }],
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
