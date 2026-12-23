import { describe, expect, test } from "bun:test";
import { PORT_CAPABILITIES } from "@seatd/protocol/capabilities";
import { missingCapabilities } from "./doctor.policy.ts";

describe("doctor capabilities", () => {
  test("each fleet capability can be satisfied by either spelling and is reported missing only once", () => {
    const old = [
      "attach-event-diverged",
      "attach-stream",
      "viewport-attach",
      "write-enc",
      "claim-window-close",
      "token-identify",
      "exit-detail",
    ];
    expect(missingCapabilities(old)).toEqual(["seat-lifecycle", "seat-messaging", "seat-status"]);
    expect(missingCapabilities(PORT_CAPABILITIES)).toEqual([]);
    expect(PORT_CAPABILITIES).not.toContain("claim-window-close");
    const missing = missingCapabilities(old);
    const legacy = missing.map((name) => name.replace("seat-", "fleet-"));
    expect(missingCapabilities([...old, ...legacy, ...missing])).toEqual([]);
    expect(missingCapabilities([...old, ...legacy])).toEqual([]);
    expect(missingCapabilities([...old, ...missing])).toEqual([]);
    for (const prefix of ["seat-", "fleet-"]) {
      const advertised = PORT_CAPABILITIES.filter((capability) => !capability.startsWith(prefix));
      expect(missingCapabilities(advertised), prefix).toEqual([]);
    }
  });
});
