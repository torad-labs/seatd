import { describe, expect, test } from "bun:test";
import { CAPABILITY, helloCapabilities, isCapabilityAdvertised, PORT_CAPABILITIES } from "./capabilities.ts";

describe("the capability list", () => {
  test("an offered capability the core does not name follows the core's, once, in the order offered", () => {
    expect(helloCapabilities(["late-b", CAPABILITY.writeEnc, "late-a", "late-b"])).toEqual([
      ...PORT_CAPABILITIES,
      "late-b",
      "late-a",
    ]);
  });
});

describe("a capability asked for by name", () => {
  const Before10e = ["write-enc", "fleet-lifecycle", "fleet-messaging", "fleet-status"];

  test("each modern capability matches exactly its own spelling and its legacy alias", () => {
    const names: readonly string[] = [
      CAPABILITY.seatLifecycle,
      CAPABILITY.seatMessaging,
      CAPABILITY.seatStatus,
    ];
    const legacy = ["fleet-lifecycle", "fleet-messaging", "fleet-status"];
    for (const advertised of [...names, ...legacy]) {
      expect(names.filter((name) => isCapabilityAdvertised([advertised], name))).toEqual([
        advertised.replace("fleet-", "seat-"),
      ]);
    }
  });

  test("a name with no other is advertised only when it is in the hello", () => {
    expect(isCapabilityAdvertised(Before10e, CAPABILITY.writeEnc)).toBe(true);
    expect(isCapabilityAdvertised(Before10e, CAPABILITY.exitDetail)).toBe(false);
    expect(isCapabilityAdvertised(Before10e, "something-newer")).toBe(false);
    expect(isCapabilityAdvertised(["something-newer"], "something-newer")).toBe(true);
  });
});
