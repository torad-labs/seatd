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

test("only an unseated launch names a peer socket by default; explicit on and off override either identity", () => {
  const launches = [
    ["unseated", UNSEATED, true],
    ["both names", SEATED, false],
    ["legacy name", Object.fromEntries([["TORAD_SEAT", SEAT]]), false],
    ["current name", Object.fromEntries([["SEATD_SEAT", SEAT]]), false],
  ] as const;
  for (const [label, env, defaultMode] of launches) {
    expect(canNamePeerSocket({ mode: undefined, env }), label).toBe(defaultMode);
    expect(canNamePeerSocket({ mode: "on", env }), label).toBe(true);
    expect(canNamePeerSocket({ mode: "off", env }), label).toBe(false);
  }
});

test("process identity stands alone; a reachable socket publishes the protocol and only a nonblank name's timestamp", () => {
  const identity = { procStart: "32713329", pidDomain: "boot-1" };
  const anonymous = { procStart: undefined, pidDomain: undefined };
  const socket = { messagingSocketPath: SOCKET, peerProtocol: 1 };
  const named = { name: " qgre-lead ", since: NAMED_AT };
  const records = [
    ["socket", { ...identity, socketPath: SOCKET }, { ...identity, ...socket }],
    ["no socket", { ...identity, socketPath: undefined }, identity],
    [
      "named socket",
      { ...anonymous, socketPath: SOCKET, named },
      { ...socket, name: "qgre-lead", nameSince: NAMED_AT },
    ],
    ["name with no socket", { ...anonymous, socketPath: undefined, named }, {}],
    ["missing name", { ...anonymous, socketPath: SOCKET, named: { ...named, name: undefined } }, socket],
    ["blank name", { ...anonymous, socketPath: SOCKET, named: { ...named, name: "  " } }, socket],
  ] as const;
  for (const [label, record, fields] of records) {
    expect(peerRecordFields(record), label).toEqual(fields);
  }
});
