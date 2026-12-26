import { describe, expect, test } from "bun:test";
import type { ConfinementBackend } from "./confinement.port.ts";

const UNAVAILABLE_RE = /confinement_unavailable/u;
const INVALID_SPEC_RE = /confinement_invalid_spec/u;

interface ConfinementContractSubject {
  readonly name: string;
  createUnavailable(): ConfinementBackend;
  createAvailable(): {
    readonly backend: ConfinementBackend;
    readonly workspace: string;
    readonly deniedPath: string;
    readonly argv: readonly string[];
    cleanup(): void;
  };
}

function confinementContract(subject: ConfinementContractSubject): void {
  describe(`ConfinementBackend contract: ${subject.name}`, () => {
    test("preflight fails closed and spawn refuses when confinement is unavailable", async () => {
      const backend = subject.createUnavailable();
      const status = await backend.preflight();
      expect(status.available).toBe(false);
      await expect(
        backend.spawn({
          argv: ["/bin/true"],
          workspace: "/tmp/seatd-k3-contract-unused",
          deniedPaths: ["/tmp/seatd-k3-contract-denied"],
        }),
      ).rejects.toThrow(UNAVAILABLE_RE);
    });

    test("spawn rejects a workspace that overlaps a denied path", async () => {
      const env = subject.createAvailable();
      try {
        await expect(
          env.backend.spawn({
            argv: env.argv,
            workspace: env.deniedPath,
            deniedPaths: [env.deniedPath],
            homeDir: "/tmp/seatd-k3-contract-home",
          }),
        ).rejects.toThrow(INVALID_SPEC_RE);
      } finally {
        env.cleanup();
      }
    });

    test("spawn rejects empty argv", async () => {
      const env = subject.createAvailable();
      try {
        await expect(
          env.backend.spawn({
            argv: [],
            workspace: env.workspace,
            deniedPaths: [env.deniedPath],
            homeDir: "/tmp/seatd-k3-contract-home",
          }),
        ).rejects.toThrow(INVALID_SPEC_RE);
      } finally {
        env.cleanup();
      }
    });
  });
}

export type { ConfinementContractSubject };
export { confinementContract };
