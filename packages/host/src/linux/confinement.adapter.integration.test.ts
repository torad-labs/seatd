import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { bareNameOutput } from "../_bare-name-launch.ts";
import { describe, test } from "../_linux-tests.ts";
import { confinementContract } from "../confinement.contract.ts";
import { createLinuxConfinement } from "./confinement.adapter.ts";

const CHILD_BROKER_FD = 3;
const TIMEOUT_MS = 10_000;
/** Names what it can still read of a denied system folder, file and certificate store, with the shell alone. */
const SYSTEM_PROBE = [
  "set -- /usr/share/*",
  '[ -e "$1" ] && echo folder',
  "(exec 3< /usr/bin/env) 2>/dev/null && echo file",
  "[ -e /etc/ssl ] && echo certificates",
  "echo ran",
].join("\n");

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
  readonly backend: ReturnType<typeof createLinuxConfinement>;
  readonly workspace: string;
  readonly deniedPath: string;
  /** A folder no sandbox names, for a program of the test's own. */
  readonly programs: string;
  readonly argv: readonly string[];
  cleanup(): void;
} {
  const root = mkdtempSync("/tmp/seatd-linux-k3-contract-");
  const workspace = `${root}/ws`;
  const deniedPath = `${root}/denied`;
  mkdirSync(workspace, { recursive: true });
  mkdirSync(deniedPath, { recursive: true });
  return {
    backend: createLinuxConfinement(),
    workspace,
    deniedPath,
    programs: `${root}/programs`,
    argv: ["/bin/true"],
    cleanup(): void {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("linux K3 confinement adapter", () => {
  confinementContract({
    name: "linux",
    createUnavailable: () => createLinuxConfinement({ bwrapPath: "" }),
    createAvailable: createContractFixture,
  });

  test("a denied path in a system folder cannot be read, named itself or through a symbolic link", async () => {
    const { backend, workspace, deniedPath, cleanup } = createContractFixture();
    try {
      const link = `${deniedPath}/shared`;
      symlinkSync("/usr/share", link);
      const outputFor = async (deniedPaths: readonly string[]): Promise<string> => {
        const proc = await backend.spawn({ argv: ["/bin/sh", "-c", SYSTEM_PROBE], workspace, deniedPaths });
        return await new Response(proc.stdout).text();
      };
      expect(await outputFor([link, "/usr/bin/env", "/etc/ssl"])).toBe("ran\n");
      expect(await outputFor([deniedPath])).toStartWith("folder\nfile\n");
    } finally {
      cleanup();
    }
  });

  test("a bare program name found only on the host's PATH runs", async () => {
    const { workspace, deniedPath, programs, cleanup } = createContractFixture();
    try {
      const adapterPath = `${import.meta.dir}/confinement.adapter.ts`;
      const create = createLinuxConfinement.name;
      expect(await bareNameOutput({ adapterPath, create, workspace, deniedPath, programs })).toBe("ran it\n");
    } finally {
      cleanup();
    }
  });
});

test("enforces filesystem boundary, allows workspace writes, and exchanges messages over SEATD_BROKER_FD", async () => {
  const root = mkdtempSync("/tmp/seatd-linux-k3-");
  try {
    const seatdRoot = `${root}/seatd-root`;
    const workspace = `${root}/workspace`;
    const fakeHome = `${root}/home`;
    mkdirSync(seatdRoot, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(`${fakeHome}/.ssh`, { recursive: true });
    writeFileSync(`${seatdRoot}/host.token`, crypto.randomUUID());
    writeFileSync(`${fakeHome}/.ssh/id_ed25519`, crypto.randomUUID());

    const backend = createLinuxConfinement();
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
