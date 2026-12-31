import { expect, test } from "bun:test";
import { replay } from "../src/run/reactions.policy.ts";
import { isolated, LIMIT_MS, snapshot, waitSettledEndpoint, waitUntil } from "./_program-session.ts";
import { buildSandboxedAgentAndToolPlan } from "./_sandbox-agent.ts";
import { buildRejectDuplicateQueuePlan } from "./_sandbox-jobs.ts";
import { buildAutoMaskedOrganismWithLoopAndBranch } from "./_sandbox-organism.ts";
import { createSealedSandboxWorld } from "./_sandbox-world.ts";

test(
  "cap.agent and network:inherit cap.program run through seatd-pipe with loopback HTTP preserved and deniedPaths masked",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home, root } = daemon.place;
    const world = await createSealedSandboxWorld(home);
    resources.defer(() => world.closeServer());

    const plan = await buildSandboxedAgentAndToolPlan(world, `${root}/host.token`);
    await daemon.host.programs.run({
      id: "sandbox-agent-tool-run",
      plan: JSON.parse(JSON.stringify(plan)),
      subject: "audit-repo",
    });

    const settled = await waitSettledEndpoint(daemon, "sandbox-agent-tool-run");
    expect(settled.cut.disposition).toBe("success");
    expect(settled.cut.values).toEqual({
      agentHint: "live-http-ok",
      isAgentWritable: true,
      isAgentSealed: true,
      toolHint: "live-http-ok",
      isToolWritable: true,
      isToolSealed: true,
    });
    expect(replay(settled.history)).toEqual(settled.cut);
  },
  LIMIT_MS,
);

test(
  "organism() auto-masks non-examiner capabilities while examiner reads sealedPaths and spawnLoop wake does not cancel active attach()",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home, root } = daemon.place;
    const world = await createSealedSandboxWorld(home);
    resources.defer(() => world.closeServer());

    const orgPlan = await buildAutoMaskedOrganismWithLoopAndBranch(world, `${root}/host.token`);
    const running = daemon.host.programs.run({
      id: "auto-masked-org-run",
      plan: JSON.parse(JSON.stringify(orgPlan)),
      subject: "campaign-auto-mask",
    });

    await Promise.race([world.branchStarted, running]);
    const queued = await waitUntil("loop wake during branch", async () => {
      const snap = await snapshot(daemon, "auto-masked-org-run");
      if (snap.endpoint.fault !== undefined || snap.cut.phase === "closed") {
        throw new Error(JSON.stringify(snap.endpoint.fault ?? snap.cut));
      }
      return snap.history.entries.find(
        ({ input }) => input.kind === "keyed" && input.event === "loopSettled",
      );
    });
    expect(queued.cut.phase).toBe("sent");
    expect(queued.cut.request?.attachment).toBeDefined();
    expect(queued.cut.queuedKeyed).toMatchObject([{ event: "loopSettled", key: "bg-loop-1" }]);
    world.releaseBranch();
    await running;
    const settled = await waitSettledEndpoint(daemon, "auto-masked-org-run");
    expect(settled.cut.disposition).toBe("graduated");
    expect(settled.cut.values).toMatchObject({
      promotedCount: 2,
      completedEras: 2,
      refusalCount: 0,
      graduatedPlaybook: ["masked-branch-v1"],
    });
    expect(replay(settled.history)).toEqual(settled.cut);
  },
  LIMIT_MS,
);

test(
  "reject-duplicate scope rejects duplicate deliveries for the same key, queues distinct keys while sent, and releases settled keys",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home } = daemon.place;
    const { programs } = daemon.host;
    const world = await createSealedSandboxWorld(home);
    resources.defer(() => world.closeServer());
    const { plan, releaseJobOnePath, ledgerPath } = await buildRejectDuplicateQueuePlan(world);

    const runId = "reject-dup-run";
    await programs.run({ id: runId, plan: JSON.parse(JSON.stringify(plan)), subject: "jobs" });

    const deliver = (key: string, eventId: string): Promise<unknown> =>
      programs.keyed({ id: runId, scope: "jobs", key, event: "jobQueued", eventId, payload: { jobId: key } });
    const firstJobPromise = deliver("job-1", "ev-job-1");

    await waitUntil("job-1 in-flight sent", async () => {
      const snap = await snapshot(daemon, runId);
      if (snap.cut.phase === "sent" && snap.cut.keyedScopes?.jobs?.activeKey === "job-1") {
        return true;
      }
    });

    await expect(deliver("job-1", "dup1")).rejects.toThrow("rejected duplicate key job-1");

    await deliver("job-2", "ev-job-2");

    const midSnap = await snapshot(daemon, runId);
    expect(midSnap.cut.phase).toBe("sent");
    expect(midSnap.cut.queuedKeyed?.map((entry) => entry.key)).toEqual(["job-2"]);

    await Bun.write(releaseJobOnePath, "release");
    await firstJobPromise;

    const afterJobTwo = await snapshot(daemon, runId);
    expect(afterJobTwo.cut.phase).toBe("waiting");
    expect(afterJobTwo.cut.values?.processedCount).toBe(2);
    expect(afterJobTwo.cut.keyedScopes?.jobs?.activeKey).toBeUndefined();

    await expect(deliver("job-1", "dup2")).rejects.toThrow("rejected duplicate key job-1");

    await deliver("job-3", "ev-job-3");

    const settled = await waitSettledEndpoint(daemon, runId);
    expect(settled.cut.disposition).toBe("success");
    expect(settled.cut.values).toEqual({ processedCount: 3, lastJob: "job-3" });
    expect((await Bun.file(ledgerPath).text()).trim().split("\n")).toEqual(["job-1", "job-2", "job-3"]);
    expect(replay(settled.history)).toEqual(settled.cut);
  },
  LIMIT_MS,
);
