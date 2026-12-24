import { describe, expect, test } from "bun:test";
import type { HostFacts } from "./host-facts.port.ts";

/*
 * What every HostFacts promises of a machine that runs the check (.dev/plans/macos-support, milestone 05), stated once
 * and run against each implementation: the memory one everywhere, Linux's on Linux, macOS's on a Mac (milestone 12).
 */

const KIBIBYTE = 1024;
const GIBIBYTE: number = KIBIBYTE * KIBIBYTE * KIBIBYTE;

/** Registers the suite under `subject` against the facts `makeFacts` gives. */
export function hostFactsContract(subject: string, makeFacts: () => HostFacts): void {
  describe(`HostFacts: ${subject}`, () => {
    test("the machine's memory, its boot and its pid space are known, and the same when read again by any reader", () => {
      const facts = makeFacts();
      const bytes = facts.memoryBytes();
      expect(bytes).toBeGreaterThanOrEqual(GIBIBYTE);
      expect(Number.isSafeInteger(bytes)).toBe(true);
      const boot = facts.bootId();
      expect(boot?.length).toBeGreaterThan(0);
      const domain = facts.pidDomain();
      expect(domain?.length).toBeGreaterThan(0);
      for (const again of [facts, makeFacts()]) {
        expect([again.memoryBytes(), again.bootId(), again.pidDomain()]).toEqual([bytes, boot, domain]);
      }
    });
  });
}
