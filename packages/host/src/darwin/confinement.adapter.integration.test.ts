import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { bareNameOutput } from "../_bare-name-launch.ts";
import { confinementFolders } from "../_confined-probe.ts";
import { pipeIn } from "../_pipe-launcher.ts";
import { testsOn } from "../_platform-tests.ts";
import { confinementContract } from "../confinement.contract.ts";
import { createDarwinConfinement } from "./confinement.adapter.ts";

const TIMEOUT_MS = 10_000;
const BG_SETTLE_WAIT_MS = 700;
const HOME_DIR_REQUIRED_RE = /homeDir is required/u;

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

type Backend = ReturnType<typeof createDarwinConfinement>;

/** The two ways a sandbox is started: by its caller itself, and through the pipe, whose journals go in the folder. */
const WAYS: readonly (readonly [string, (folder: string) => Backend])[] = [
  ["by its caller", (): Backend => createDarwinConfinement()],
  ["through the pipe", (folder: string): Backend => createDarwinConfinement({ launcher: pipeIn(folder) })],
];

async function runBgChildProbe(
  backendIn: (folder: string) => Backend,
): Promise<{ readonly exitCode: number; readonly hasMarker: boolean }> {
  const root = mkdtempSync("/tmp/seatd-darwin-k3-bg-");
  try {
    const workspace = `${root}/workspace`;
    const fakeHome = `${root}/home`;
    mkdirSync(workspace, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    const marker = `${workspace}/bg-survived.txt`;
    const proc = await backendIn(root).spawn({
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
  const journals = mkdtempSync("/tmp/seatd-darwin-k3-pipes-");
  afterAll(() => {
    rmSync(journals, { recursive: true, force: true });
  });

  describe("darwin K3 confinement adapter", () => {
    confinementContract({
      name: "darwin, through the pipe",
      trueProgram: "/usr/bin/true",
      createUnavailable: () => createDarwinConfinement({ sandboxExecPath: "", launcher: pipeIn(journals) }),
      createAvailable: () => createDarwinConfinement({ launcher: pipeIn(journals) }),
    });
    confinementContract({
      name: "darwin",
      trueProgram: "/usr/bin/true",
      createUnavailable: () => createDarwinConfinement({ sandboxExecPath: "" }),
      createAvailable: createDarwinConfinement,
    });

    test("a launch refused for a path Seatbelt cannot name leaves no scratch folder behind", async () => {
      const { workspace, deniedPath, homeDir, remove } = await confinementFolders();
      const scratchFolders = (): readonly string[] =>
        readdirSync("/tmp").filter((name) => name.startsWith("seatd-k3-scratch-"));
      const backend = createDarwinConfinement();
      try {
        // Once the preflight is done the launch waits for nothing, so no test beside this one makes a folder meanwhile.
        await backend.preflight();
        const before = scratchFolders();
        const refusal = await backend
          .spawn({ argv: ["/usr/bin/true"], workspace, deniedPaths: [`${deniedPath}/my"dir`], homeDir })
          .catch(String);
        expect(scratchFolders()).toEqual(before);
        expect(refusal).toContain("unsafe character in sandbox path");
      } finally {
        await remove();
      }
    });

    test("a bare program name found only on the host's PATH runs", async () => {
      const { workspace, deniedPath, programs, remove } = await confinementFolders();
      try {
        const adapterPath = `${import.meta.dir}/confinement.adapter.ts`;
        const create = createDarwinConfinement.name;
        expect(await bareNameOutput({ adapterPath, create, workspace, deniedPath, programs })).toBe(
          "ran it\n",
        );
      } finally {
        await remove();
      }
    });
  });
});

testsOn("darwin", () => {
  const journals = mkdtempSync("/tmp/seatd-darwin-k3-pipes-");
  afterAll(() => {
    rmSync(journals, { recursive: true, force: true });
  });

  test("a confined program reads none of the journals the pipe keeps, wherever they are", async () => {
    const { workspace, deniedPath, homeDir, remove } = await confinementFolders();
    const elsewhere = `${journals}/elsewhere`;
    await Bun.write(`${elsewhere}/journal.ndjson`, "recorded");
    try {
      const backend = createDarwinConfinement({ launcher: { ...pipeIn(journals), folders: [elsewhere] } });
      const launched = await backend.spawn({
        argv: ["/bin/sh", "-c", `cat ${elsewhere}/journal.ndjson || ls ${journals}/pipes || echo DENIED`],
        workspace,
        deniedPaths: [deniedPath],
        homeDir,
      });
      expect(await new Response(launched.stdout).text()).toBe("DENIED\n");
    } finally {
      await remove();
    }
  });

  for (const [way, backendIn] of WAYS) {
    test(`started ${way}, requires homeDir, denies signals to external processes, and isolates scratchDir outside workspace`, async () => {
      const result = await runHardeningProbes(backendIn(journals));
      expect(result.missingHomeError).toMatch(HOME_DIR_REQUIRED_RE);
      expect(result.signalOut).toBe("DENIED");
      expect(result.turn1Code).toBe(0);
      expect(result.turn2Code).toBe(0);
      expect(result.turn2Out).toBe("DENIED");
    });

    test(`started ${way}, terminates background children when the confined process exits normally`, async () => {
      const result = await runBgChildProbe(backendIn);
      expect(result.exitCode).toBe(0);
      expect(result.hasMarker).toBe(false);
    });
  }
});
