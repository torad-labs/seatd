import { describe, expect, test } from "bun:test";
import {
  buildHelloResult,
  CAPABILITY,
  type HelloBuilds,
  helloCapabilities,
  isCapabilityAdvertised,
  isWriteEncoding,
  PORT_CAPABILITIES,
  PROTOCOL_1_CAPABILITIES,
  WRITE_ENCODINGS,
} from "./capabilities.ts";

const PROTOCOL_1_COUNT = 4;
const BUILDS: HelloBuilds = { daemon: { kind: "source", bun: "1.4.5" }, holder: null };
const FIRST_FLEET_POSITION = 4;
const AFTER_EXIT_DETAIL_POSITION = 9;
const A_NUMBER = 7;

describe("the capability list", () => {
  test("protocol 1 advertises exactly four, in the order the legacy declares them", () => {
    expect(PROTOCOL_1_CAPABILITIES).toEqual([
      "attach-event-diverged",
      "attach-stream",
      "viewport-attach",
      "write-enc",
    ]);
  });

  test("a daemon with no extension appends the core's own capabilities, the seatd names last, and moves none of the four", () => {
    expect(PORT_CAPABILITIES).toEqual([
      "attach-event-diverged",
      "attach-stream",
      "viewport-attach",
      "write-enc",
      "fleet-lifecycle",
      "fleet-messaging",
      "fleet-status",
      "token-identify",
      "exit-detail",
      "seat-lifecycle",
      "seat-messaging",
      "seat-status",
      "kill-episode-label",
    ]);
    expect(PORT_CAPABILITIES.slice(0, PROTOCOL_1_COUNT)).toEqual([...PROTOCOL_1_CAPABILITIES]);
  });

  test("an offered capability the core does not name follows the core's, once, in the order offered", () => {
    expect(helloCapabilities(["late-b", "late-a", "late-b"])).toEqual([
      ...PORT_CAPABILITIES,
      "late-b",
      "late-a",
    ]);
  });

  test("offering a core capability again does not list it twice or move it", () => {
    expect(helloCapabilities([CAPABILITY.fleetStatus, CAPABILITY.writeEnc])).toEqual([...PORT_CAPABILITIES]);
  });
});

describe("the capability keys", () => {
  test("each capability has a key, and the keys name the strings the wire carries", () => {
    expect(CAPABILITY).toEqual({
      attachEventDiverged: "attach-event-diverged",
      attachStream: "attach-stream",
      viewportAttach: "viewport-attach",
      writeEnc: "write-enc",
      fleetLifecycle: "fleet-lifecycle",
      fleetMessaging: "fleet-messaging",
      fleetStatus: "fleet-status",
      tokenIdentify: "token-identify",
      exitDetail: "exit-detail",
      seatLifecycle: "seat-lifecycle",
      seatMessaging: "seat-messaging",
      seatStatus: "seat-status",
      killEpisodeLabel: "kill-episode-label",
    });
  });
});

describe("the capability positions", () => {
  test("the fleet-* strings stay where they were, so a client reading them by position still finds them", () => {
    expect(PORT_CAPABILITIES.slice(FIRST_FLEET_POSITION, AFTER_EXIT_DETAIL_POSITION)).toEqual([
      "fleet-lifecycle",
      "fleet-messaging",
      "fleet-status",
      "token-identify",
      "exit-detail",
    ]);
  });

  test("the lists cannot be edited by a caller that reads them", () => {
    expect(Object.isFrozen(PROTOCOL_1_CAPABILITIES)).toBe(true);
    expect(Object.isFrozen(PORT_CAPABILITIES)).toBe(true);
    expect(Object.isFrozen(helloCapabilities(["probe-notes"]))).toBe(true);
  });
});

describe("a capability asked for by name", () => {
  const Before10e = ["write-enc", "fleet-lifecycle", "fleet-messaging", "fleet-status"];
  const SeatdOnly = ["write-enc", "seat-lifecycle", "seat-messaging", "seat-status"];

  test("a seatd name is answered by the old name a daemon from before 10e advertises", () => {
    for (const capability of [CAPABILITY.seatLifecycle, CAPABILITY.seatMessaging, CAPABILITY.seatStatus]) {
      expect(isCapabilityAdvertised(Before10e, capability)).toBe(true);
      expect(isCapabilityAdvertised(SeatdOnly, capability)).toBe(true);
    }
  });

  test("each seatd name is answered only by its own old name", () => {
    expect(isCapabilityAdvertised(["fleet-lifecycle"], CAPABILITY.seatStatus)).toBe(false);
    expect(isCapabilityAdvertised(["fleet-status"], CAPABILITY.seatMessaging)).toBe(false);
    expect(isCapabilityAdvertised(["fleet-messaging"], CAPABILITY.seatLifecycle)).toBe(false);
  });

  test("a name with no other is advertised only when it is in the hello", () => {
    expect(isCapabilityAdvertised(Before10e, CAPABILITY.writeEnc)).toBe(true);
    expect(isCapabilityAdvertised(Before10e, CAPABILITY.exitDetail)).toBe(false);
    expect(isCapabilityAdvertised(Before10e, "something-newer")).toBe(false);
    expect(isCapabilityAdvertised(["something-newer"], "something-newer")).toBe(true);
  });

  test("a hello from before the label-checked kill does not offer it, so a client does not send the label", () => {
    // Such a daemon parses `kill` with the seat alone, ignores a label and kills whichever seat holds the name.
    for (const older of [Before10e, SeatdOnly, PORT_CAPABILITIES.slice(0, -1)]) {
      expect(isCapabilityAdvertised(older, CAPABILITY.killEpisodeLabel)).toBe(false);
    }
    expect(isCapabilityAdvertised(PORT_CAPABILITIES, CAPABILITY.killEpisodeLabel)).toBe(true);
  });

  test("a hello with neither name offers neither", () => {
    expect(isCapabilityAdvertised([], CAPABILITY.seatLifecycle)).toBe(false);
    expect(isCapabilityAdvertised(["write-enc"], CAPABILITY.fleetLifecycle)).toBe(false);
  });
});

describe("write encodings", () => {
  test("two encodings carry raw bytes, in the legacy's order", () => {
    expect(WRITE_ENCODINGS).toEqual(["latin1", "base64"]);
  });

  test("only those two are encodings", () => {
    expect(isWriteEncoding("latin1")).toBe(true);
    expect(isWriteEncoding("base64")).toBe(true);
    for (const candidate of ["utf8", "rot13", "LATIN1", "", A_NUMBER, null, undefined]) {
      expect(isWriteEncoding(candidate)).toBe(false);
    }
  });
});

describe("the hello", () => {
  test("it reports authentication, the version, the capabilities and the encodings", () => {
    expect(buildHelloResult(BUILDS)).toEqual({
      authenticated: true,
      protocolVersion: 1,
      capabilities: [
        "attach-event-diverged",
        "attach-stream",
        "viewport-attach",
        "write-enc",
        "fleet-lifecycle",
        "fleet-messaging",
        "fleet-status",
        "token-identify",
        "exit-detail",
        "seat-lifecycle",
        "seat-messaging",
        "seat-status",
        "kill-episode-label",
      ],
      writeEnc: ["latin1", "base64"],
      builds: BUILDS,
    });
  });

  test("given the legacy's list it is the legacy's hello result", () => {
    expect(buildHelloResult(BUILDS, PROTOCOL_1_CAPABILITIES)).toEqual({
      authenticated: true,
      protocolVersion: 1,
      capabilities: ["attach-event-diverged", "attach-stream", "viewport-attach", "write-enc"],
      writeEnc: ["latin1", "base64"],
      builds: BUILDS,
    });
  });

  test("the version is the literal 1, which a client compares literally", () => {
    expect(buildHelloResult(BUILDS).protocolVersion).toBe(1);
  });
});
