import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ConfinementBackend } from "./confinement.port.ts";

const UNAVAILABLE_RE = /confinement_unavailable/u;
const INVALID_SPEC_RE = /confinement_invalid_spec/u;
const EXECUTABLE = 0o755;

interface ConfinementContractSubject {
  readonly name: string;
  /** The module of the adapter, and the export that creates it, for a process of its own to launch with. */
  readonly adapter: { readonly module: string; readonly create: string };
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

    test("a bare program name found only on the host's PATH runs", async () => {
      const { module, create } = subject.adapter;
      const { workspace, deniedPath, cleanup } = subject.createAvailable();
      const folder = mkdtempSync("/tmp/seatd-k3-path-");
      try {
        writeFileSync(`${folder}/seatd-bare-program`, '#!/bin/sh\necho "ran $1"\n');
        chmodSync(`${folder}/seatd-bare-program`, EXECUTABLE);
        const spec = {
          argv: ["seatd-bare-program", "it"],
          workspace,
          deniedPaths: [deniedPath],
          homeDir: "/tmp/seatd-k3-contract-home",
        };
        // A process looks names up on the PATH it started with, so the launch is another process's.
        const launch = [
          `import { ${create} } from ${JSON.stringify(module)};`,
          `const proc = await ${create}().spawn(${JSON.stringify(spec)});`,
          "await Bun.write(Bun.stdout, await new Response(proc.stdout).text());",
        ].join("\n");
        const env = Object.fromEntries([["PATH", `${folder}:${Bun.env.PATH}`]]);
        const launcher = Bun.spawnSync([process.execPath, "-e", launch], { env });
        expect(launcher.stdout.toString()).toBe("ran it\n");
      } finally {
        rmSync(folder, { recursive: true, force: true });
        cleanup();
      }
    });
  });
}

export type { ConfinementContractSubject };
export { confinementContract };
