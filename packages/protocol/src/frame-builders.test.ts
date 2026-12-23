import { describe, expect, test } from "bun:test";
import {
  buildAttachExitFrame,
  buildAttachOutputFrame,
  buildDetailedExitFrame,
  buildDivergedFrame,
  buildErrorFrame,
  buildEventFrame,
  buildHelloFrame,
  buildOkFrame,
  buildTokenFrame,
  buildVerbFrame,
} from "./frame-builders.ts";
import { encodeFrame } from "./frame-codec.ts";

/**
 * Each case compares the serialized frame, not the object, because protocol 1 is copied byte for
 * byte and `JSON.stringify` keeps the order the keys were written in.
 */

const seat = "builder-a";
const EPISODE_LABEL = "episodeLabel";
const TOKEN_LENGTH = 64;
const EARLY_LABEL_LENGTH = 8000;
const LATE_LABEL_LENGTH = 9000;
// The label that, in the detailed exit of a seat named "s", fills a frame to the byte.
const FRAME_LIMIT = 262_144;
const EMPTY_EXIT =
  '{"type":"event","event":"exit","seat":"s","end":"natural","pid":7,"labels":{"episodeLabel":""}}';
const SEAT_NAME_NEAR_THE_LIMIT = 255_000;
const SEAT_NAME_THAT_LEAVES_NO_ROOM = 262_080;
const legacyCapabilities = [
  "attach-event-diverged",
  "attach-stream",
  "viewport-attach",
  "write-enc",
] as const;

describe("the handshake", () => {
  test("the token and its protocol 1 hello keep the exact legacy field order", () => {
    expect(JSON.stringify(buildTokenFrame("a".repeat(TOKEN_LENGTH)))).toBe(
      `{"token":"${"a".repeat(TOKEN_LENGTH)}"}`,
    );
    expect(JSON.stringify(buildHelloFrame(legacyCapabilities))).toBe(
      '{"ok":true,"result":{"authenticated":true,"protocolVersion":1,' +
        '"capabilities":["attach-event-diverged","attach-stream","viewport-attach","write-enc"],' +
        '"writeEnc":["latin1","base64"]}}',
    );
  });

  test("the port's hello adds the core's capabilities at the end of the list", () => {
    expect(JSON.stringify(buildHelloFrame())).toBe(
      '{"ok":true,"result":{"authenticated":true,"protocolVersion":1,' +
        '"capabilities":["attach-event-diverged","attach-stream","viewport-attach","write-enc",' +
        '"fleet-lifecycle","fleet-messaging","fleet-status","token-identify","exit-detail",' +
        '"seat-lifecycle","seat-messaging","seat-status","kill-episode-label"],' +
        '"writeEnc":["latin1","base64"]}}',
    );
  });
});

test("protocol 1 preserves request and response key order and omits unused arguments", () => {
  const exchange = [
    buildVerbFrame("write", { seat, bytes: "ls\r" }),
    buildErrorFrame({ code: "UNKNOWN_SEAT", reason: "unknown seat builder-a" }),
    buildVerbFrame("list"),
    buildOkFrame({ seats: [] }),
  ];
  expect(exchange.map((frame) => JSON.stringify(frame))).toEqual([
    '{"verb":"write","args":{"seat":"builder-a","bytes":"ls\\r"}}',
    '{"ok":false,"error":"UNKNOWN_SEAT","reason":"unknown seat builder-a"}',
    '{"verb":"list"}',
    '{"ok":true,"result":{"seats":[]}}',
  ]);
});

describe("events", () => {
  test("only a live attach carries the output and exact exit status; subscriber notifications are bare", () => {
    const events = [
      buildAttachOutputFrame(seat, "done\r\n"),
      buildEventFrame("output", seat),
      buildEventFrame("screen-hash-change", seat),
      buildDivergedFrame(seat),
      buildAttachExitFrame({ seat, exitCode: 137, signal: 9 }),
    ];
    expect(events.map((frame) => JSON.stringify(frame))).toEqual([
      '{"type":"event","event":"output","seat":"builder-a","data":"done\\r\\n"}',
      '{"type":"event","event":"output","seat":"builder-a"}',
      '{"type":"event","event":"screen-hash-change","seat":"builder-a"}',
      '{"type":"event","event":"diverged","seat":"builder-a"}',
      '{"type":"event","event":"exit","seat":"builder-a","exitCode":137,"signal":9}',
    ]);
  });
});

describe("the detailed exit", () => {
  test("the field order is stable with or without a process, episode and labels", () => {
    const full = buildDetailedExitFrame({
      seat,
      end: "natural",
      pid: 41_522,
      labels: { episodeLabel: "ep-41" },
    });
    const empty = buildDetailedExitFrame({ seat, end: null, pid: null, labels: {} });
    expect([full, empty].map((frame) => JSON.stringify(frame))).toEqual([
      '{"type":"event","event":"exit","seat":"builder-a","end":"natural","pid":41522,"labels":{"episodeLabel":"ep-41"}}',
      '{"type":"event","event":"exit","seat":"builder-a","end":null,"pid":null,"labels":{}}',
    ]);
  });
});

describe("the detailed exit too large for a frame", () => {
  test("a detailed exit too large for a frame leaves out the longest labels first, until it fits, and names them in the map's order", () => {
    const frame = buildDetailedExitFrame({
      seat: "s".repeat(SEAT_NAME_NEAR_THE_LIMIT),
      end: "killed",
      pid: 7,
      labels: { early: "e".repeat(EARLY_LABEL_LENGTH), run: "nightly", late: "l".repeat(LATE_LABEL_LENGTH) },
    });
    expect(frame.labels).toEqual({ run: "nightly" });
    expect(frame.omittedLabels).toEqual(["early", "late"]);
    expect(encodeFrame(frame).ok).toBe(true);
  });

  test("the label that exactly fills the frame yields only when adding an own __proto__ label", () => {
    const episodeLabel = "a".repeat(FRAME_LIMIT - EMPTY_EXIT.length);
    const full = buildDetailedExitFrame({ seat: "s", end: "natural", pid: 7, labels: { episodeLabel } });
    expect(JSON.stringify(full).length).toBe(FRAME_LIMIT);
    expect(full.labels).toEqual({ episodeLabel });
    expect(encodeFrame(full).ok).toBe(true);
    const labels = Object.fromEntries([
      ["__proto__", "p"],
      ["episodeLabel", episodeLabel],
    ]);
    const frame = buildDetailedExitFrame({ seat: "s", end: "natural", pid: 7, labels });
    expect(JSON.stringify(frame)).toBe(
      '{"type":"event","event":"exit","seat":"s","end":"natural","pid":7,' +
        '"labels":{"__proto__":"p"},"omittedLabels":["' +
        `${EPISODE_LABEL}"]}`,
    );
  });

  test("a seat name that leaves no room for a detailed exit gets the plain exit, which fits", () => {
    const longSeat = "s".repeat(SEAT_NAME_THAT_LEAVES_NO_ROOM);
    const frame = buildDetailedExitFrame({ seat: longSeat, end: "natural", pid: 7, labels: { run: "x" } });
    expect(frame).toEqual({ type: "event", event: "exit", seat: longSeat });
    expect(encodeFrame(frame).ok).toBe(true);
  });
});
