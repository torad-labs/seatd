import { describe, expect, test } from "bun:test";
import { confinementFolders, launchProbe, probeReport } from "./_confined-probe.ts";
import type { ConfinedProcess, ConfinementBackend } from "./confinement.port.ts";
import { run } from "./posix/_socket-files.ts";

const SETTLE_MS = 500;
const KILLED = 137;
const UNAVAILABLE_RE = /confinement_unavailable/u;
const INVALID_SPEC_RE = /confinement_invalid_spec/u;
const OVERLAP_RE = /confinement_invalid_spec: workspace overlaps denied path/u;
const CHILD_BROKER_FD = 3;
const CREDENTIAL_FOLDERS: readonly string[] = [
  ".claude",
  ".splice",
  ".ssh",
  ".config",
  ".gnupg",
  ".aws",
  ".seatd-pipes",
  "Library/Keychains",
];

interface ConfinementContractSubject {
  readonly name: string;
  /** Where the platform keeps a program that only succeeds. */
  readonly trueProgram: string;
  createUnavailable(): ConfinementBackend;
  createAvailable(): ConfinementBackend;
}

/**
 * The platform's backend, its preflight done. `expect().rejects` runs an event loop of its own until its promise
 * settles, and one that waits there for the preflight's child can lose the exit of a child a test beside it waits for.
 */
async function preparedBackend(subject: ConfinementContractSubject): Promise<ConfinementBackend> {
  const backend = subject.createAvailable();
  await backend.preflight();
  return backend;
}

function refusalTests(subject: ConfinementContractSubject): void {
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

  test("spawn rejects a workspace that overlaps a denied path or a credential folder, however it is written", async () => {
    const { workspace, deniedPath, homeDir, remove } = await confinementFolders();
    const backend = await preparedBackend(subject);
    const launch = { argv: [subject.trueProgram], deniedPaths: [`${deniedPath}/`], homeDir: `${homeDir}/` };
    try {
      for (const overlapping of [
        deniedPath,
        `${deniedPath}/inside`,
        `${workspace}/../denied`,
        ...CREDENTIAL_FOLDERS.map((name) => `${homeDir}/${name}`),
      ]) {
        const refused = backend.spawn({ ...launch, workspace: overlapping });
        await expect(refused, overlapping).rejects.toThrow(OVERLAP_RE);
      }
      const sibling = `${deniedPath}-sibling`;
      await run(["mkdir", sibling]);
      const launched = await backend.spawn({ ...launch, workspace: sibling });
      expect(await launched.exited).toBe(0);
    } finally {
      await remove();
    }
  });

  test("spawn rejects empty argv", async () => {
    const { workspace, deniedPath, homeDir, remove } = await confinementFolders();
    const backend = await preparedBackend(subject);
    try {
      await expect(
        backend.spawn({ argv: [], workspace, deniedPaths: [deniedPath], homeDir }),
      ).rejects.toThrow(INVALID_SPEC_RE);
    } finally {
      await remove();
    }
  });
}

function boundaryTest(subject: ConfinementContractSubject): void {
  test("enforces the boundary, allows workspace writes, and exchanges messages over SEATD_BROKER_FD", async () => {
    const folders = await confinementFolders();
    try {
      const backend = subject.createAvailable();
      expect((await backend.preflight()).available).toBe(true);
      const launched = await launchProbe(backend, folders);
      expect(launched.broker).toBeDefined();
      const { fd, probe } = await probeReport(launched);
      expect(fd).toBe(CHILD_BROKER_FD);
      expect(probe.first).not.toBe("LEAKED");
      expect(probe.second).not.toBe("LEAKED");
      await launched.broker?.write("broker-ack\n");
      expect(await launched.exited).toBe(0);
      expect(await new Response(launched.stdout).text()).toBe("broker-ack\n");
      expect(await Bun.file(`${folders.workspace}/built.txt`).text()).toBe("ok");
    } finally {
      await folders.remove();
    }
  });
}

/** The ways a launch is ended from outside: by its caller, and as at its time limit, when one process is killed. */
const ENDS: readonly (readonly [string, (launched: ConfinedProcess) => unknown])[] = [
  ["by its caller", (launched: ConfinedProcess): void => launched.kill()],
  [
    "at its time limit",
    (launched: ConfinedProcess): Promise<unknown> => run(["kill", "-KILL", String(launched.pid)]),
  ],
];

function endTests(subject: ConfinementContractSubject): void {
  for (const [way, end] of ENDS) {
    test(`a launch ended ${way} ends with everything it started`, async () => {
      const { workspace, deniedPath, homeDir, remove } = await confinementFolders();
      try {
        const launched = await subject.createAvailable().spawn({
          argv: [
            "/bin/sh",
            "-c",
            "echo >> beats; (while :; do echo >> beats; sleep 0.1; done) & echo started; sleep 60",
          ],
          workspace,
          deniedPaths: [deniedPath],
          homeDir,
        });
        const { value } = await launched.stdout.getReader().read();
        expect(new TextDecoder().decode(value)).toBe("started\n");
        await end(launched);
        expect(await launched.exited).toBe(KILLED);
        await Bun.sleep(SETTLE_MS);
        const beats = await Bun.file(`${workspace}/beats`).text();
        await Bun.sleep(SETTLE_MS);
        expect(beats).not.toBe("");
        expect(await Bun.file(`${workspace}/beats`).text()).toBe(beats);
      } finally {
        await remove();
      }
    });
  }
}

function confinementContract(subject: ConfinementContractSubject): void {
  describe(`ConfinementBackend contract: ${subject.name}`, () => {
    refusalTests(subject);
    boundaryTest(subject);
    endTests(subject);
  });
}

export { confinementContract };
