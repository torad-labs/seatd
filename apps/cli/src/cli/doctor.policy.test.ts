import { describe, expect, test } from "bun:test";
import { PORT_CAPABILITIES } from "@seatd/protocol/capabilities";
import { missingCapabilities } from "./doctor.policy.ts";

describe("doctor capabilities", () => {
  test("a daemon needs each fleet capability under its seat- name, and no fleet- one", () => {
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
    const modern = PORT_CAPABILITIES.filter((capability) => !capability.startsWith("fleet-"));
    expect(missingCapabilities(modern)).toEqual([]);
  });
});
