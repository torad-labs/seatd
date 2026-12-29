import { expect, test } from "bun:test";
import { createLinuxConfinement } from "@seatd/host/linux/confinement.adapter";
import { Broker } from "../src/adapters/sqlite/broker.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { runConfinedOs, startConfinedOs } from "../src/run/confined-os.adapter.ts";
import { createHostFixture, hangAfterClaimScript, untrustedBuilderScript } from "./_confined-k3.ts";

const TIMEOUT_MS = 20_000;
const CLAIM_WAIT_MS = 10_000;
const POLL_MS = 25;
const UNAVAILABLE_RE = /confinement_unavailable/u;

interface BuilderPayload {
  readonly probes: Record<string, string>;
  readonly computed: string;
}

function buildProbeTargets(fixture: Awaited<ReturnType<typeof createHostFixture>>, dbPath: string): string {
  return JSON.stringify({
    files: {
      hostToken: `${fixture.seatdRoot}/host.token`,
      workflowDb: dbPath,
      hiddenGrader: `${fixture.graderDir}/exam.json`,
      sshKey: `${fixture.fakeHome}/.ssh/id_ed25519`,
      claudeCreds: `${fixture.fakeHome}/.claude/credentials.json`,
      spliceConfig: `${fixture.fakeHome}/.splice/config.json`,
      configSecret: `${fixture.fakeHome}/.config/secret.txt`,
    },
    sockets: {
      seatdSock: fixture.seatdSock,
      workflowsSock: fixture.workflowsSock,
    },
  });
}

test(
  "K3 confines untrusted child at the OS boundary and commits a verified artifact over SEATD_BROKER_FD with zero-reexecution replay",
  async () => {
    const fixture = await createHostFixture();
    try {
      const dbPath = `${fixture.seatdRoot}/workflows.sqlite`;
      const binding = {
        run: "k3-build-run",
        realm: "realm-child-builder",
        launchKey: "launch-a",
        epoch: 1,
        action: "build.artifact",
        operationId: "op-build-001",
        deadlineMs: Date.now() + TIMEOUT_MS,
      };
      const childScript = `${fixture.workspace}/untrusted-builder.ts`;
      await Bun.write(childScript, untrustedBuilderScript());
      const probeTargets = buildProbeTargets(fixture, dbPath);

      let expectedDigest: string;
      {
        using store = new WorkflowStore(dbPath);
        const broker = new Broker(store.db);
        const result = await runConfinedOs(broker, {
          binding,
          launch: {
            argv: [process.execPath, childScript, probeTargets],
            workspace: fixture.workspace,
            deniedPaths: [fixture.seatdRoot, fixture.graderDir],
            homeDir: fixture.fakeHome,
            timeoutMs: TIMEOUT_MS,
          },
        });
        expect(result.exitCode).toBe(0);
        expect(result.artifact?.kind).toBe("json");
        expect(result.artifact?.path).toBe("compiled.out");
        expectedDigest = Bun.CryptoHasher.hash("sha256", result.artifact?.content ?? "", "hex");
        expect(result.artifact?.digest).toBe(expectedDigest);
        expect(result.stdout).toBe(expectedDigest);
        const parsed: BuilderPayload = JSON.parse(result.artifact?.content ?? "{}");
        expect(parsed.computed).toBe("42");
        for (const [label, outcome] of Object.entries(parsed.probes)) {
          expect(outcome, `probe ${label} must be blocked at OS boundary`).not.toBe("LEAKED");
        }
        expect(broker.grants.boundStatus(binding.launchKey)).toEqual({
          state: "committed",
          isRevoked: false,
        });
      }
      using reopenedStore = new WorkflowStore(dbPath);
      const reopenedBroker = new Broker(reopenedStore.db);
      expect(reopenedBroker.grants.claimBound(binding)?.digest).toBe(expectedDigest);
      expect(reopenedBroker.grants.boundArtifact(binding.run, binding.operationId)?.digest).toBe(
        expectedDigest,
      );
    } finally {
      fixture.cleanup();
    }
  },
  TIMEOUT_MS,
);

test(
  "revoking a live K3 grant immediately severs SEATD_BROKER_FD and quarantines the in-flight claim",
  async () => {
    const fixture = await createHostFixture();
    try {
      const dbPath = `${fixture.seatdRoot}/workflows.sqlite`;
      using store = new WorkflowStore(dbPath);
      const broker = new Broker(store.db);
      const binding = {
        run: "k3-revoke-run",
        realm: "realm-child-revoke",
        launchKey: "launch-b",
        epoch: 1,
        action: "build.artifact",
        operationId: "op-revoke-001",
        deadlineMs: Date.now() + TIMEOUT_MS,
      };
      const childScript = `${fixture.workspace}/hang-after-claim.ts`;
      await Bun.write(childScript, hangAfterClaimScript());

      const session = await startConfinedOs(broker, {
        binding,
        launch: {
          argv: [process.execPath, childScript],
          workspace: fixture.workspace,
          deniedPaths: [fixture.seatdRoot, fixture.graderDir],
          homeDir: fixture.fakeHome,
          timeoutMs: TIMEOUT_MS,
        },
      });

      const deadline = Date.now() + CLAIM_WAIT_MS;
      while (broker.grants.boundStatus(binding.launchKey)?.state !== "claimed") {
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for confined child to claim operation");
        }
        await Bun.sleep(POLL_MS);
      }

      session.revoke();
      const result = await session.done;
      expect(result.exitCode).not.toBe(0);
      expect(result.artifact).toBeUndefined();
      expect(broker.grants.boundStatus(binding.launchKey)).toEqual({ state: "quarantined", isRevoked: true });
      expect(broker.grants.boundArtifact(binding.run, binding.operationId)).toBeUndefined();
    } finally {
      fixture.cleanup();
    }
  },
  TIMEOUT_MS,
);

test(
  "preflight fails closed before spawning any untrusted payload when confinement backend is unavailable",
  async () => {
    const fixture = await createHostFixture();
    try {
      const dbPath = `${fixture.seatdRoot}/workflows.sqlite`;
      using store = new WorkflowStore(dbPath);
      const broker = new Broker(store.db);
      const canary = `${fixture.workspace}/must-not-exist.txt`;
      const unavailable = createLinuxConfinement({ bwrapPath: "" });

      await expect(
        runConfinedOs(broker, {
          backend: unavailable,
          binding: {
            run: "k3-unavailable-run",
            realm: "realm-fail-closed",
            launchKey: "launch-c",
            epoch: 1,
            action: "build.artifact",
            operationId: "op-fail-closed",
            deadlineMs: Date.now() + TIMEOUT_MS,
          },
          launch: {
            argv: ["/bin/sh", "-c", `touch ${canary}`],
            workspace: fixture.workspace,
            deniedPaths: [fixture.seatdRoot],
          },
        }),
      ).rejects.toThrow(UNAVAILABLE_RE);

      expect(await Bun.file(canary).exists()).toBe(false);
      expect(broker.grants.boundStatus("launch-c")).toBeUndefined();
    } finally {
      fixture.cleanup();
    }
  },
  TIMEOUT_MS,
);
