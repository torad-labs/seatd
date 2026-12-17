import { describe, expect, test } from "bun:test";
import type { BuildIdentity } from "./build-identity.ts";
import { type HelloBuilds, helloCapabilities } from "./capabilities.ts";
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
const LONG_LABEL_LENGTH = 200_000;
const EARLY_LABEL_LENGTH = 8000;
const LATE_LABEL_LENGTH = 9000;
// The label that, in the detailed exit of a seat named "s", fills a frame to the byte.
const LABEL_THAT_FILLS_THE_FRAME = 262_069;
const SEAT_NAME_NEAR_THE_LIMIT = 255_000;
const SEAT_NAME_THAT_LEAVES_NO_ROOM = 262_080;
const DAEMON_BUILD: BuildIdentity = {
  kind: "built",
  version: "0.2.0",
  commit: "a054e54",
  dirty: false,
  bun: "1.4.5",
  id: "one",
};
const DAEMON_BUILD_WIRE =
  '"build":{"kind":"built","version":"0.2.0","commit":"a054e54","dirty":false,"bun":"1.4.5","id":"one"}';
/** A daemon with no holder now, which names its own build alone. */
const NO_HOLDER: HelloBuilds = { daemon: DAEMON_BUILD, holder: undefined };
const legacyCapabilities = [
  "attach-event-diverged",
  "attach-stream",
  "viewport-attach",
  "write-enc",
] as const;

describe("the handshake", () => {
  test("the first frame is the token and nothing else", () => {
    expect(JSON.stringify(buildTokenFrame("a".repeat(TOKEN_LENGTH)))).toBe(
      `{"token":"${"a".repeat(TOKEN_LENGTH)}"}`,
    );
  });

  test("the hello is the reply to the token, as the protocol spec writes it, with the daemon's build after it", () => {
    expect(JSON.stringify(buildHelloFrame(NO_HOLDER, legacyCapabilities))).toBe(
      '{"ok":true,"result":{"authenticated":true,"protocolVersion":1,' +
        '"capabilities":["attach-event-diverged","attach-stream","viewport-attach","write-enc"],' +
        `"writeEnc":["latin1","base64"],${DAEMON_BUILD_WIRE}}}`,
    );
  });

  test("the legacy's four keys keep their bytes and their order, so a client that reads only them reads the same", () => {
    const legacy =
      '{"ok":true,"result":{"authenticated":true,"protocolVersion":1,' +
      '"capabilities":["attach-event-diverged","attach-stream","viewport-attach","write-enc"],' +
      '"writeEnc":["latin1","base64"]';
    for (const holder of [undefined, null, DAEMON_BUILD]) {
      expect(
        JSON.stringify(buildHelloFrame({ daemon: DAEMON_BUILD, holder }, legacyCapabilities)),
      ).toStartWith(`${legacy},`);
    }
  });

  test("the holder's build follows the daemon's, null for a holder too old to name it", () => {
    const holderBuild: BuildIdentity = { kind: "source", bun: "1.4.5" };
    const named = JSON.stringify(buildHelloFrame({ daemon: DAEMON_BUILD, holder: holderBuild }, []));
    const older = JSON.stringify(buildHelloFrame({ daemon: DAEMON_BUILD, holder: null }, []));
    expect(named).toEndWith(`${DAEMON_BUILD_WIRE},"holderBuild":{"kind":"source","bun":"1.4.5"}}}`);
    expect(older).toEndWith(`${DAEMON_BUILD_WIRE},"holderBuild":null}}`);
  });

  test("the port's hello adds the core's capabilities at the end of the list", () => {
    expect(JSON.stringify(buildHelloFrame(NO_HOLDER))).toBe(
      '{"ok":true,"result":{"authenticated":true,"protocolVersion":1,' +
        '"capabilities":["attach-event-diverged","attach-stream","viewport-attach","write-enc",' +
        '"fleet-lifecycle","fleet-messaging","fleet-status","token-identify","exit-detail",' +
        '"seat-lifecycle","seat-messaging","seat-status","kill-episode-label"],' +
        `"writeEnc":["latin1","base64"],${DAEMON_BUILD_WIRE}}}`,
    );
  });

  test("a running extension's capability follows the core's, which keep the port's order", () => {
    expect(JSON.stringify(buildHelloFrame(NO_HOLDER, helloCapabilities(["probe-notes"])))).toBe(
      '{"ok":true,"result":{"authenticated":true,"protocolVersion":1,' +
        '"capabilities":["attach-event-diverged","attach-stream","viewport-attach","write-enc",' +
        '"fleet-lifecycle","fleet-messaging","fleet-status","token-identify","exit-detail",' +
        '"seat-lifecycle","seat-messaging","seat-status","kill-episode-label","probe-notes"],' +
        `"writeEnc":["latin1","base64"],${DAEMON_BUILD_WIRE}}}`,
    );
  });
});

describe("requests", () => {
  test("a verb with arguments", () => {
    expect(JSON.stringify(buildVerbFrame("write", { seat, bytes: "ls\r" }))).toBe(
      '{"verb":"write","args":{"seat":"builder-a","bytes":"ls\\r"}}',
    );
  });

  test("a verb that takes nothing sends no args key at all", () => {
    expect(JSON.stringify(buildVerbFrame("list"))).toBe('{"verb":"list"}');
  });
});

describe("replies", () => {
  test("a success with an empty result", () => {
    expect(JSON.stringify(buildOkFrame({}))).toBe('{"ok":true,"result":{}}');
  });

  test("a refusal names its code and its reason", () => {
    expect(JSON.stringify(buildErrorFrame({ code: "UNKNOWN_SEAT", reason: "unknown seat builder-a" }))).toBe(
      '{"ok":false,"error":"UNKNOWN_SEAT","reason":"unknown seat builder-a"}',
    );
  });
});

describe("events", () => {
  test("a subscriber's output carries the kind and the seat, and no payload", () => {
    expect(JSON.stringify(buildEventFrame("output", seat))).toBe(
      '{"type":"event","event":"output","seat":"builder-a"}',
    );
  });

  test("a subscriber's exit carries no payload either", () => {
    expect(JSON.stringify(buildEventFrame("exit", seat))).toBe(
      '{"type":"event","event":"exit","seat":"builder-a"}',
    );
  });

  test("a screen hash change is a notification, and carries no hash", () => {
    const frame = buildEventFrame("screen-hash-change", seat);
    expect(JSON.stringify(frame)).toBe('{"type":"event","event":"screen-hash-change","seat":"builder-a"}');
    expect(Object.keys(frame)).toEqual(["type", "event", "seat"]);
  });

  test("an attach observer's output carries the bytes", () => {
    expect(JSON.stringify(buildAttachOutputFrame(seat, "done\r\n"))).toBe(
      '{"type":"event","event":"output","seat":"builder-a","data":"done\\r\\n"}',
    );
  });

  test("an attach observer's exit carries the code and the signal", () => {
    expect(JSON.stringify(buildAttachExitFrame({ seat, exitCode: 0, signal: 0 }))).toBe(
      '{"type":"event","event":"exit","seat":"builder-a","exitCode":0,"signal":0}',
    );
  });

  test("a killed seat reports 137 and signal 9", () => {
    expect(JSON.stringify(buildAttachExitFrame({ seat, exitCode: 137, signal: 9 }))).toBe(
      '{"type":"event","event":"exit","seat":"builder-a","exitCode":137,"signal":9}',
    );
  });
});

describe("the detailed exit", () => {
  test("a detailed subscriber's exit adds the end, the pid and the labels after the seat, in that order", () => {
    const frame = buildDetailedExitFrame({
      seat,
      end: "natural",
      pid: 41_522,
      labels: { episodeLabel: "ep-41" },
    });
    expect(JSON.stringify(frame)).toBe(
      '{"type":"event","event":"exit","seat":"builder-a","end":"natural","pid":41522,"labels":{"episodeLabel":"ep-41"}}',
    );
  });

  test("a detailed exit with no episode or process writes null, and no labels as {}", () => {
    expect(JSON.stringify(buildDetailedExitFrame({ seat, end: null, pid: null, labels: {} }))).toBe(
      '{"type":"event","event":"exit","seat":"builder-a","end":null,"pid":null,"labels":{}}',
    );
  });

  test("a detailed exit that fits keeps every label, however long", () => {
    const frame = buildDetailedExitFrame({
      seat,
      end: "natural",
      pid: 7,
      labels: { episodeLabel: "a".repeat(LONG_LABEL_LENGTH) },
    });
    expect(frame).toEqual({
      type: "event",
      event: "exit",
      seat,
      end: "natural",
      pid: 7,
      labels: { episodeLabel: "a".repeat(LONG_LABEL_LENGTH) },
    });
  });

  test("the episode label of a protocol 1 spawn that filled its frame is left out of its exit, which names it", () => {
    // `{"verb":"spawn","args":{"seat":"s","provider":"claude","episodeLabel":L}}` is 262143 bytes.
    const frame = buildDetailedExitFrame({
      seat: "s",
      end: "natural",
      pid: 41_522,
      labels: { episodeLabel: "a".repeat(LABEL_THAT_FILLS_THE_FRAME) },
    });
    expect(JSON.stringify(frame)).toBe(
      '{"type":"event","event":"exit","seat":"s","end":"natural","pid":41522,' +
        '"labels":{},"omittedLabels":["' +
        `${EPISODE_LABEL}"]}`,
    );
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

  test("a label named __proto__ stays a label in a shaped exit", () => {
    const labels = Object.fromEntries([
      ["__proto__", "p"],
      ["episodeLabel", "a".repeat(LABEL_THAT_FILLS_THE_FRAME)],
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

describe("divergence", () => {
  test("divergence is told to an observer whose queue filled", () => {
    expect(JSON.stringify(buildDivergedFrame(seat))).toBe(
      '{"type":"event","event":"diverged","seat":"builder-a"}',
    );
  });
});
