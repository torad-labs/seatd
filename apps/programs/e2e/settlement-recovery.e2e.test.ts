import { expect, test } from "bun:test";
import { ATTEMPT_LEASES_VERB, readAttemptLeaseReply } from "@seatd/protocol/attempt-leases";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { isolated, LIMIT_MS, snapshot } from "./_program-session.ts";
import { applications, applied, launch, observation, observed, setup } from "./_settlement.ts";

test(
  "a child deadline and negative release fail locally without stopping an independent seat",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { root, home } = daemon.place;
    const sibling = await daemon.host.spawn({
      seat: "neighbor",
      provider: "cat",
      workDir: home,
      extraArgs: [],
    });
    expect(sibling.ok).toBe(true);
    const id = "outer";
    const port = "child";
    const child = setup(home, "reject");
    const { programs } = daemon.host;
    await programs.run(launch(id, setup(home, "none", port, child)));
    const key = { id, port, trigger: "once" };
    await programs.attach({ ...key, revision: 0, child: JSON.parse(JSON.stringify(child)) });
    await programs.trigger({ ...key, epoch: 1 });
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const links = new Links(store);
    const childId = links.read(id, port)?.child;
    if (childId === undefined) {
      throw new Error("No admitted child");
    }
    await observed(daemon, childId, "failed");
    await observed(daemon, id, "proven");
    expect(links.read(id, port)).toMatchObject({ state: "failed", result: { status: "incomplete" } });
    expect(new Endpoints(store).read(childId)).toMatchObject({
      settled: true,
      fault: expect.stringContaining("release.failed"),
    });
    expect(new ReactionStore(store).read(childId).cut.finalizers?.at(-1)?.receipt?.outcome).toBe(
      "release.failed",
    );
    expect(await daemon.host.status("neighbor")).toMatchObject({ ok: true });
    expect(await programs.show({ id })).toMatchObject({
      cut: { frontier: { consumed: [{ fact: { isPositive: false } }] } },
    });
  },
  LIMIT_MS,
);

test(
  "a closed run resumes claimed cleanup by lookup and fences the remaining release after a crash",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home } = daemon.place;
    const id = "during-release";
    const interrupted = Promise.allSettled([daemon.host.programs.run(launch(id, setup(home, "release")))]);
    await applied(home, "release");
    const before = await snapshot(daemon, id);
    expect(before.cut).toMatchObject({ phase: "closed", cleanup: "pending", disposition: "settling" });
    expect(before.cut.finalizers?.[0]?.request).toBeUndefined();
    const reopened = await session.restart();
    await interrupted;
    await Bun.write(`${home}/resume`, "return");
    await observed(reopened, id, "proven");
    const after = await snapshot(reopened, id);
    expect(after.endpoint.leaseBindings?.tool?.fence).toBeGreaterThan(
      before.endpoint.leaseBindings?.tool?.fence ?? 0,
    );
    expect(after.cut.finalizers?.map((entry) => entry.receipt?.outcome)).toEqual([
      "archiveProof.ok",
      "release.ok",
    ]);
    expect(after.cut.disposition).toBe("success");
    expect(await applications(home, "release")).toHaveLength(1);
    expect(await applications(home, "archiveProof")).toHaveLength(1);
    expect(await reopened.host.replayProgram({ id })).toEqual<typeof after.cut>(after.cut);
  },
  LIMIT_MS,
);

async function stopBeforeRelease(daemon: Parameters<typeof snapshot>[0], id: string): Promise<void> {
  const { root, home } = daemon.place;

  // Hold the lease writer without changing its data. The independent run
  // journal can commit the last receipt, but retirement cannot pass release.
  using lock = new WorkflowStore(":memory:");
  lock.db.run("ATTACH DATABASE ? AS leases", [`${root}/attempt-leases.sqlite`]);
  lock.db.run("BEGIN IMMEDIATE");
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const journal = new ReactionStore(store);
  await Bun.write(`${home}/resume`, "return");
  await changed(root, { signal: new AbortController().signal, deadline: Date.now() + LIMIT_MS }, () => {
    const { cut } = journal.read(id);
    if (cut.cleanup === "pending" && !cut.finalizers?.some((entry) => entry.status === "draining")) {
      return Promise.resolve(true);
    }
    return Promise.resolve(undefined);
  });
  await daemon.kill();
}

for (const scenario of [
  { gate: "archiveProof", state: "leased", actions: [] },
  { gate: "no-finalizers", state: "leased", actions: [] },
  { gate: "archiveProof", state: "released", actions: ["release"] },
  { gate: "archiveProof", state: "available", actions: ["release", "reset"] },
]) {
  test(
    `pending cleanup after ${scenario.gate} preserves success with a ${scenario.state} fence`,
    async () => {
      await using resources = new AsyncDisposableStack();
      const session = await isolated(resources);
      const { daemon } = session;
      const { home } = daemon.place;
      const id = "before-retirement";
      const interrupted = Promise.allSettled([
        daemon.host.programs.run(launch(id, setup(home, scenario.gate))),
      ]);
      let last = scenario.gate;
      let outcomes = ["archiveProof.ok", "release.ok"];
      if (last === "no-finalizers") {
        last = "grade";
        outcomes = [];
      }
      await applied(home, last);
      const lease = (await snapshot(daemon, id)).endpoint.leaseBindings?.tool;
      if (!lease) {
        throw new Error("Missing exclusive tool lease");
      }
      for (const action of scenario.actions) {
        expect(
          await daemon.host.call(ATTEMPT_LEASES_VERB, {
            args: { action, ...lease },
            read: readAttemptLeaseReply,
          }),
        ).toMatchObject({ ok: true });
      }
      await stopBeforeRelease(daemon, id);
      await interrupted;
      const reopened = await session.restart();
      // Join the recovered writer instead of depending on another directory
      // notification after SQLite makes the final WAL transaction visible.
      await reopened.host.programs.reconcile({ id }, { timeoutMs: LIMIT_MS });
      const after = await snapshot(reopened, id);
      expect(after.cut).toMatchObject({ disposition: "success", cleanup: "proven" });
      expect(after.cut.finalizers?.map((entry) => entry.receipt?.outcome) ?? []).toEqual(outcomes);
      expect(await applications(home, last)).toHaveLength(1);
      const inventory = await reopened.host.call(ATTEMPT_LEASES_VERB, {
        args: { action: "inspect", environmentId: lease.environmentId },
        read: readAttemptLeaseReply,
      });
      expect(inventory).toMatchObject({
        ok: true,
        value: {
          environments: [
            {
              state: "available",
              fence: lease.fence + Number(scenario.actions.length === 0),
            },
          ],
        },
      });
      expect(await reopened.host.replayProgram({ id })).toEqual<typeof after.cut>(after.cut);
    },
    LIMIT_MS,
  );
}

test(
  "duplicate startup and a durable capture without notification recover one instance and one publication",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const id = "missed-notification";
    const launchRequest = launch(id, setup(home, "none", "approval"));
    await daemon.host.programs.run(launchRequest);
    const before = await snapshot(daemon, id);
    await daemon.host.programs.run(launchRequest);
    const fact = observation("approval");
    {
      // Simulate the capture writer dying after commit, before the wake is delivered.
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      new ReactionStore(store).capture(id, { at: Date.now(), input: { kind: "observe", fact } });
      expect(new ReactionStore(store).read(id).cut.phase).toBe("waiting");
    }
    const reopened = await session.restart();
    await observed(reopened, id, "proven");
    const after = await snapshot(reopened, id);
    expect(after.endpoint.key).toBe(before.endpoint.key);
    expect(after.history.admission.binding).toEqual(before.history.admission.binding);
    expect(after.cut.disposition).toBe("success");
    await reopened.host.programs.observe({ id, observation: fact });
    expect(await applications(home, "grade")).toHaveLength(1);
  },
  LIMIT_MS,
);

test(
  "a delayed mandatory label gates publication but an unread observer and duplicates never block another run",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home } = daemon.place;
    const id = "publication";
    const { programs } = daemon.host;
    await programs.run(launch(id, setup(home, "none", "label")));
    await programs.call("subscribe", {
      id,
      profile: {
        id: "optional",
        revision: 1,
        reader: "operator",
        fields: ["receipt.outcome"],
        retention: 64,
      },
    });
    expect((await snapshot(daemon, id)).cut.phase).toBe("waiting");
    await programs.run(launch("independent", setup(home, "none")));
    expect(await applications(home, "grade")).toHaveLength(1);
    const reviewer = await snapshot(daemon, "independent");
    const grade = reviewer.history.entries.find(
      ({ input }) => input.kind === "receipt" && input.receipt.outcome === "grade.ok",
    )?.input;
    if (grade?.kind !== "receipt") {
      throw new Error("Independent reviewer did not return a grade");
    }
    const fact = { ...observation("label"), reference: grade.receipt.application };
    expect((await snapshot(daemon, id)).cut.request).toBeUndefined();
    await programs.observe({ id, observation: fact });
    const done = await snapshot(daemon, id);
    expect(done.cut.disposition).toBe("success");
    await programs.observe({ id, observation: fact });
    expect((await snapshot(daemon, id)).history).toEqual(done.history);
    expect(done.cut.frontier?.consumed).toMatchObject([{ fact }]);
    expect(await applications(home, "grade")).toHaveLength(2);
  },
  LIMIT_MS,
);
