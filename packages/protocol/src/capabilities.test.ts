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
  const advertised = ["write-enc", "seat-lifecycle"];

  test("a capability is advertised only when it is in the hello", () => {
    expect(isCapabilityAdvertised(advertised, CAPABILITY.writeEnc)).toBe(true);
    expect(isCapabilityAdvertised(advertised, CAPABILITY.exitDetail)).toBe(false);
    expect(isCapabilityAdvertised(advertised, "something-newer")).toBe(false);
    expect(isCapabilityAdvertised(["something-newer"], "something-newer")).toBe(true);
  });
});
