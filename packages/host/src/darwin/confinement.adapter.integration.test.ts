import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { bareNameOutput } from "../_bare-name-launch.ts";
import { testsOn } from "../_platform-tests.ts";
import { confinementContract } from "../confinement.contract.ts";
import { createDarwinConfinement } from "./confinement.adapter.ts";

const CHILD_BROKER_FD = 3;
const TIMEOUT_MS = 10_000;
const BG_SETTLE_WAIT_MS = 700;
const HOME_DIR_REQUIRED_RE = /homeDir is required/u;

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
  /** A folder no sandbox names, for a program of the test's own. */
  readonly programs: string;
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
    programs: `${root}/programs`,
    argv: ["/usr/bin/true"],
    cleanup(): void {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function runHardeningProbes(backend: ReturnType<typeof createDarwinConfinement>): Promise<{
  readonly signalOut: string;
  readonly turn1Code: number;
  readonly turn2Code: number;
  readonly turn2Out: string;
  readonly missingHomeError: string;
}> {
  const root = mkdtempSync("/tmp/seatd-darwin-k3-hardening-");
  try {
    const workspace = `${root}/workspace`;
    const outsideTarget = `${root}/outside`;
    const fakeHome = `${root}/home`;
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outsideTarget, { recursive: true });
    mkdirSync(`${fakeHome}/.ssh`, { recursive: true });

    let missingHomeError = "";
    try {
      await backend.spawn({ argv: ["/usr/bin/true"], workspace, deniedPaths: [] });
    } catch (error) {
      missingHomeError = String(error);
    }
    const sigProc = await backend.spawn({
      argv: ["/bin/sh", "-c", `kill -0 ${process.pid} 2>/dev/null && echo LEAKED || echo DENIED`],
      workspace,
      deniedPaths: [],
      homeDir: fakeHome,
      timeoutMs: TIMEOUT_MS,
    });
    await sigProc.exited;
    const signalOut = (await new Response(sigProc.stdout).text()).trim();
    const turn1 = await backend.spawn({
      argv: ["/bin/sh", "-c", `ln -s ${outsideTarget} "$PWD/.seatd-tmp"`],
      workspace,
      deniedPaths: [],
      homeDir: fakeHome,
      timeoutMs: TIMEOUT_MS,
    });
    const turn1Code = await turn1.exited;
    const turn2 = await backend.spawn({
      argv: ["/bin/sh", "-c", `touch ${outsideTarget}/escaped.txt 2>/dev/null && echo LEAKED || echo DENIED`],
      workspace,
      deniedPaths: [],
      homeDir: fakeHome,
      timeoutMs: TIMEOUT_MS,
    });
    const turn2Code = await turn2.exited;
    const turn2Out = (await new Response(turn2.stdout).text()).trim();
    return { signalOut, turn1Code, turn2Code, turn2Out, missingHomeError };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function runBgChildProbe(): Promise<{ readonly exitCode: number; readonly hasMarker: boolean }> {
  const root = mkdtempSync("/tmp/seatd-darwin-k3-bg-");
  try {
    const workspace = `${root}/workspace`;
    const fakeHome = `${root}/home`;
    mkdirSync(workspace, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    const marker = `${workspace}/bg-survived.txt`;
    const proc = await createDarwinConfinement().spawn({
      argv: ["/bin/sh", "-c", `(sleep 0.5; touch ${marker}) & exit 0`],
      workspace,
      deniedPaths: [],
      homeDir: fakeHome,
      timeoutMs: TIMEOUT_MS,
    });
    const exitCode = await proc.exited;
    await Bun.sleep(BG_SETTLE_WAIT_MS);
    return { exitCode, hasMarker: await Bun.file(marker).exists() };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

testsOn("darwin", () => {
  describe("darwin K3 confinement adapter", () => {
    confinementContract({
      name: "darwin",
      createUnavailable: () => createDarwinConfinement({ sandboxExecPath: "" }),
      createAvailable: createContractFixture,
    });

    test("a launch refused for a path Seatbelt cannot name leaves no scratch folder behind", async () => {
      const env = createContractFixture();
      const scratchFolders = (): readonly string[] =>
        readdirSync("/tmp").filter((name) => name.startsWith("seatd-k3-scratch-"));
      const before = scratchFolders();
      try {
        await expect(
          env.backend.spawn({
            argv: env.argv,
            workspace: env.workspace,
            deniedPaths: [`${env.deniedPath}/my"dir`],
            homeDir: env.deniedPath,
          }),
        ).rejects.toThrow("unsafe character in sandbox path");
        expect(scratchFolders()).toEqual(before);
      } finally {
        env.cleanup();
      }
    });

    test("a bare program name found only on the host's PATH runs", async () => {
      const { workspace, deniedPath, programs, cleanup } = createContractFixture();
      try {
        const adapterPath = `${import.meta.dir}/confinement.adapter.ts`;
        const create = createDarwinConfinement.name;
        expect(await bareNameOutput({ adapterPath, create, workspace, deniedPath, programs })).toBe(
          "ran it\n",
        );
      } finally {
        cleanup();
      }
    });
  });
});

testsOn("darwin", () => {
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
      expect((await backend.preflight()).available).toBe(true);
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

testsOn("darwin", () => {
  test("requires homeDir, denies signals to external processes, and isolates scratchDir outside workspace", async () => {
    const result = await runHardeningProbes(createDarwinConfinement());
    expect(result.missingHomeError).toMatch(HOME_DIR_REQUIRED_RE);
    expect(result.signalOut).toBe("DENIED");
    expect(result.turn1Code).toBe(0);
    expect(result.turn2Code).toBe(0);
    expect(result.turn2Out).toBe("DENIED");
  });

  test("terminates background children when the confined process exits normally", async () => {
    const result = await runBgChildProbe();
    expect(result.exitCode).toBe(0);
    expect(result.hasMarker).toBe(false);
  });
});
