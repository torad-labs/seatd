import { describe, expect, test } from "bun:test";
import { PORT_CAPABILITIES } from "@seatd/protocol/capabilities";
import { type DoctorCheck, doctorWire, failedChecks, missingCapabilities } from "./doctor.policy.ts";

describe("doctor capabilities", () => {
  test("a daemon that advertises everything the port does misses nothing the CLI needs", () => {
    expect(missingCapabilities(PORT_CAPABILITIES)).toEqual([]);
  });

  test("a daemon from before the fleet verbs is missing exactly the fleet capabilities, named as seatd names them", () => {
    const old = PORT_CAPABILITIES.filter(
      (capability) => !(capability.startsWith("fleet-") || capability.startsWith("seat-")),
    );
    expect(missingCapabilities(old)).toEqual(["seat-lifecycle", "seat-messaging", "seat-status"]);
  });

  test("a daemon from before 10e, advertising only the fleet-* names, misses nothing", () => {
    const beforeNames = PORT_CAPABILITIES.filter((capability) => !capability.startsWith("seat-"));
    expect(beforeNames).toContain("fleet-status");
    expect(missingCapabilities(beforeNames)).toEqual([]);
  });

  test("a daemon advertising only the seat-* names misses nothing", () => {
    const afterNames = PORT_CAPABILITIES.filter((capability) => !capability.startsWith("fleet-"));
    expect(afterNames).toContain("seat-status");
    expect(missingCapabilities(afterNames)).toEqual([]);
  });

  test("an older daemon with claims on misses nothing either, because no extension's capability is required", () => {
    // The hello a daemon with claims on sent until claims left seatd (f87e8f6): claim-window-close sat fifth,
    // a capability this build's core list does not name.
    const claimsOn = [
      "attach-event-diverged",
      "attach-stream",
      "viewport-attach",
      "write-enc",
      "claim-window-close",
      "fleet-lifecycle",
      "fleet-messaging",
      "fleet-status",
      "token-identify",
      "exit-detail",
      "seat-lifecycle",
      "seat-messaging",
      "seat-status",
    ];
    expect(PORT_CAPABILITIES).not.toContain("claim-window-close");
    expect(missingCapabilities(claimsOn)).toEqual([]);
  });
});

describe("doctor report", () => {
  test("counts only the failures, and the wire carries every check as it ran, with the start order", () => {
    const checks: DoctorCheck[] = [
      { name: "socket", status: "fail", detail: "no socket at /r/seatd.sock", remediation: "start it" },
      { name: "token", status: "ok", detail: "/r/host.token" },
      { name: "hello", status: "skipped", detail: "needs the socket" },
      { name: "holder", status: "warn", detail: "no holder", remediation: "start seatd-holder" },
    ];
    expect(failedChecks(checks).map((check) => check.name)).toEqual(["socket"]);
    expect(doctorWire(checks)).toEqual({
      checks: [
        { name: "socket", status: "fail", detail: "no socket at /r/seatd.sock", remediation: "start it" },
        { name: "token", status: "ok", detail: "/r/host.token", remediation: null },
        { name: "hello", status: "skipped", detail: "needs the socket", remediation: null },
        { name: "holder", status: "warn", detail: "no holder", remediation: "start seatd-holder" },
      ],
      startOrder: ["seatd-holder", "seatd-daemon"],
    });
  });
});
