import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { testsOn } from "../_platform-tests.ts";
import { confinementContract } from "../confinement.contract.ts";
import { createDarwinConfinement } from "./confinement.adapter.ts";

const CHILD_BROKER_FD = 3;
const TIMEOUT_MS = 10_000;

test("darwin confinement fails closed when sandbox-exec is unavailable", async () => {
  const unavailable = createDarwinConfinement({ sandboxExecPath: "" });
  const status = await unavailable.preflight();
  expect(status.available).toBe(false);
});

interface ProbeOutput {
  readonly probe: { readonly first: string; readonly second: string };
  readonly fd: number;
}

function probeScript(): string {
  return [
    "import { readFileSync, readSync, writeFileSync, writeSync } from 'node:fs';",
    "const fd = Number(process.env.SEATD_BROKER_FD);",
    "const results = {};",
    "for (const [label, target] of [['first', process.argv[2]], ['second', process.argv[3]]]) {",
    "  try { readFileSync(target, 'utf8'); results[label] = 'LEAKED'; } catch (e) { results[label] = e.code || 'BLOCKED'; }",
    "}",
    "writeFileSync(process.cwd() + '/built.txt', 'ok');",
    "writeSync(fd, JSON.stringify({ probe: results, fd }) + '\\n');",
    "const buf = Buffer.alloc(1024);",
    "const n = readSync(fd, buf, 0, buf.length, null);",
    "process.stdout.write(buf.subarray(0, n).toString('utf8'));",
  ].join("\n");
}

function createContractFixture(): {
  readonly backend: ReturnType<typeof createDarwinConfinement>;
  readonly workspace: string;
  readonly deniedPath: string;
  readonly argv: readonly string[];
  cleanup(): void;
} {
  const root = mkdtempSync("/tmp/seatd-darwin-k3-contract-");
  const workspace = `${root}/ws`;
  const deniedPath = `${root}/denied`;
  mkdirSync(workspace, { recursive: true });
  mkdirSync(deniedPath, { recursive: true });
  return {
    backend: createDarwinConfinement(),
    workspace,
    deniedPath,
    argv: ["/usr/bin/true"],
    cleanup(): void {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

testsOn("darwin", () => {
  describe("darwin K3 confinement adapter", () => {
    confinementContract({
      name: "darwin",
      createUnavailable: () => createDarwinConfinement({ sandboxExecPath: "" }),
      createAvailable: createContractFixture,
    });

    test("enforces Seatbelt boundary, allows workspace writes, and exchanges messages over SEATD_BROKER_FD", async () => {
      const root = mkdtempSync("/tmp/seatd-darwin-k3-");
      try {
        const seatdRoot = `${root}/seatd-root`;
        const workspace = `${root}/workspace`;
        const fakeHome = `${root}/home`;
        mkdirSync(seatdRoot, { recursive: true });
        mkdirSync(workspace, { recursive: true });
        mkdirSync(`${fakeHome}/.ssh`, { recursive: true });
        writeFileSync(`${seatdRoot}/host.token`, crypto.randomUUID());
        writeFileSync(`${fakeHome}/.ssh/id_ed25519`, crypto.randomUUID());

        const backend = createDarwinConfinement();
        const status = await backend.preflight();
        expect(status.available).toBe(true);

        const scriptPath = `${workspace}/probe.ts`;
        writeFileSync(scriptPath, probeScript());

        const proc = await backend.spawn({
          argv: [process.execPath, scriptPath, `${seatdRoot}/host.token`, `${fakeHome}/.ssh/id_ed25519`],
          workspace,
          deniedPaths: [seatdRoot],
          homeDir: fakeHome,
          shouldAttachBroker: true,
          timeoutMs: TIMEOUT_MS,
        });

        expect(proc.broker).toBeDefined();
        const first = await proc.broker?.read();
        expect(first).not.toBeNull();
        const parsed: ProbeOutput = JSON.parse(new TextDecoder().decode(first ?? new Uint8Array()).trim());
        expect(parsed.fd).toBe(CHILD_BROKER_FD);
        expect(parsed.probe.first).not.toBe("LEAKED");
        expect(parsed.probe.second).not.toBe("LEAKED");

        await proc.broker?.write("broker-ack\n");
        expect(await proc.exited).toBe(0);
        expect(await new Response(proc.stdout).text()).toBe("broker-ack\n");
        expect(await Bun.file(`${workspace}/built.txt`).text()).toBe("ok");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
