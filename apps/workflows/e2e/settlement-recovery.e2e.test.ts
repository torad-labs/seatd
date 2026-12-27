import { expect, test } from "bun:test";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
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
    await programs.call("attach", { ...key, revision: 0, child: JSON.parse(JSON.stringify(child)) });
    await programs.call("trigger", { ...key, epoch: 1 });
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const links = new Links(store);
    const childId = links.read(id, port)?.child;
    if (childId === undefined || childId === "") {
      throw new Error("No admitted child");
    }
    await observed(daemon, childId, "failed");
    await observed(daemon, id, "proven");
    expect(links.read(id, port)).toMatchObject({ state: "failed", result: { status: "incomplete" } });
    expect(new Endpoints(store).read(childId)).toMatchObject({
      settled: true,
      fault: expect.stringContaining("release.failed"),
    });
    expect(reactions(store).read(childId).cut.finalizers?.at(-1)?.receipt?.outcome).toBe("release.failed");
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
    expect(await reopened.host.replayProgram({ id })).toEqual(JSON.parse(JSON.stringify(after.cut)));
  },
  LIMIT_MS,
);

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
      reactions(store).capture(id, { at: Date.now(), input: { kind: "observe", fact } });
      expect(reactions(store).read(id).cut.phase).toBe("waiting");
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
