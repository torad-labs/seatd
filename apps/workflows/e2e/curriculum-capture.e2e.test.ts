import { expect, test } from "bun:test";
import { settle } from "../../../examples/programs/curriculum-capture.ts";
import { replayDirectory } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { manifest, observe, play, runCohort } from "./_curriculum-browser.ts";
import { Capture, roster } from "./_curriculum-capture.ts";

const TIMEOUT_MS = 60_000;
const REPEATS = 6;
const TOTAL: number = REPEATS * 2;
const VERSION = "served-r1";

function sample(index: number): ReturnType<typeof manifest>[number] {
  const trial = manifest("inventory")[index];
  if (!trial) {
    throw new Error("Missing task");
  }
  return trial;
}

test(
  "an interrupted mutation stays unresolved after reopen; an unfulfilled minimum cannot publish",
  async () => {
    using dir = replayDirectory();
    const path = `${dir.path}/native.sqlite`;
    const trial = sample(0);
    const slot = { trial, id: "mutate" };
    const contract = roster("interrupted", [slot.id], VERSION, { minimum: 1 });
    let attempt: string;
    let changed: Awaited<ReturnType<typeof observe>>[number] | undefined;
    {
      using previous = new Capture(path, contract);
      const [issued] = previous.begin([slot]);
      if (!issued) {
        throw new Error("Missing physical attempt");
      }
      ({ attempt } = issued);
      // Drop the writer after the DOM mutation and before appending a trajectory.
      [changed] = await observe(dir.path, [
        { trial, attempt, rule: "identity", served: VERSION, hasInjection: false, fault: "cleanup" },
      ]);
    }
    if (!changed) {
      throw new Error("No mutation");
    }
    expect(changed.after).toContain(trial.target);
    expect(changed.cleaned).toBe(false);
    using reopened = new Capture(path, contract);
    const missing: ReturnType<typeof settle> = { status: "interrupted", missing: [slot.id], physical: 1 };
    expect(settle(reopened.read())).toEqual(missing);
    expect(reopened.append([{ ...slot, row: changed }])).toEqual(missing);
    expect(() => reopened.begin([slot])).toThrow("not replaceable");
    expect(reopened.read().allocations.map((row) => row.attempt)).toEqual([attempt]);

    using short = new Capture(path, roster("below-minimum", [slot.id], VERSION, { minimum: 1 }));
    const [next] = short.begin([slot]);
    if (!next) {
      throw new Error("Missing trial");
    }
    const [lost] = await play(dir.path, [
      { trial, attempt: next.attempt, rule: "noop", served: VERSION, hasInjection: false },
    ]);
    if (!lost) {
      throw new Error("Missing action");
    }
    expect(short.append([{ ...slot, row: lost }])).toEqual({
      status: "insufficient",
      eligible: 0,
      minimum: 1,
      physical: 1,
    });
    expect(() => short.begin([slot])).toThrow("not replaceable");
  },
  TIMEOUT_MS,
);

function archivedCounts(path: string): number[] {
  // v1 stored the back-edge budget by node, outcome and fork, not outer iteration.
  const edge = JSON.stringify(["inner", "no", null]);
  {
    using archive = new WorkflowStore(path);
    const graph = {
      id: "nested",
      digest: "v1",
      status: "end",
      effects: [],
      cases: [],
      plan: { node: "inner", outcome: "no", max: REPEATS - 1 },
      counters: { [edge]: REPEATS - 1 },
    };
    archive.db.run("INSERT INTO runs VALUES(?,1,?,?,?,0)", [
      graph.id,
      graph.digest,
      graph.status,
      JSON.stringify(graph),
    ]);
  }
  using archive = new WorkflowStore(path);
  const previous: {
    counters: Record<string, number>;
    plan: { node: string; outcome: string; max: number };
  } = JSON.parse(JSON.stringify(archive.read("nested")));
  const { counters, plan } = previous;
  const used = counters[JSON.stringify([plan.node, plan.outcome, null])] ?? 0;
  return [1 + used, 1 + plan.max - used];
}

test(
  "the archived inner edge is spent on the second entry; independent browser scopes each receive six",
  async () => {
    using dir = replayDirectory();
    const path = `${dir.path}/archive.sqlite`;
    expect(archivedCounts(path)).toEqual([REPEATS, 1]);

    const goal = roster("fresh", ["first", "second"], VERSION, {
      minimum: 0,
      repeats: REPEATS,
      replacements: 1,
    });
    using capture = new Capture(`${dir.path}/native.sqlite`, goal);
    const jobs = goal.plan.batch.slots.map(({ id }, index) => ({ id, trial: sample(index) }));
    const requests = jobs.map(({ trial }, index) => ({
      trial,
      served: VERSION,
      rule: "identity" as const,
      hasInjection: false,
      ...(index === 0 && { fault: "application" as const }),
    }));
    const { originals, outcome: result, responses } = await runCohort(dir.path, capture, requests);
    const [original] = originals;
    const [current] = responses;
    const [job] = jobs;
    if (!(job && original && current)) {
      throw new Error("Missing attempt");
    }
    expect(current.attempt).not.toBe(original.attempt);
    expect(capture.read().allocations.at(-1)?.supersedes).toBe(original.attempt);
    expect(() => capture.append([{ ...job, row: original }])).toThrow("Stale");
    expect(settle(capture.read())).toEqual(result);
    if (result.status !== "complete") {
      throw new Error("Unsettled scope");
    }
    expect(result.physical).toBe(TOTAL + 1);
    expect(result.receipts[0]?.attempt).toBe(current.attempt);
    const [first] = result.receipts;
    if (!first) {
      throw new Error("No first receipt");
    }
    const corrupted = capture.read();
    const last = corrupted.allocations.find((entry) => entry.id === jobs.at(-1)?.id);
    if (!last) {
      throw new Error("No last receipt");
    }
    last.receipt = first;
    expect(() => settle(corrupted)).toThrow("duplicate");
    const positions = result.receipts.map((row) => JSON.parse(row.subject).slot);
    const expected = Array.from({ length: REPEATS }, (_, index) => index);
    expect(positions).toEqual([...expected, ...expected]);
  },
  TIMEOUT_MS,
);

test(
  "empty selection, missing work and an authorized early close have different durable cuts",
  async () => {
    using dir = replayDirectory();
    const path = `${dir.path}/native.sqlite`;
    using none = new Capture(path, roster("none", [], VERSION, { minimum: 0 }));
    expect((await runCohort(dir.path, none, [])).outcome).toEqual({ status: "empty" });
    expect(none.read().allocations).toEqual([]);
    const plan = {
      ...roster("prefix", ["a", "b", "c"], VERSION, { minimum: 1 }),
      authorizedStop: { after: 1, reason: "target reached" },
    };
    {
      using capture = new Capture(path, plan);
      const trial = sample(1);
      const [allocation] = capture.begin([{ trial, id: "a" }]);
      if (!allocation) {
        throw new Error("No admitted slot");
      }
      expect(() => capture.stop(1, "target reached")).toThrow("settled prefix");
      const [row] = await play(dir.path, [
        { trial, served: VERSION, attempt: allocation.attempt, rule: "identity", hasInjection: false },
      ]);
      if (!row) {
        throw new Error("No observation");
      }
      expect(capture.append([{ id: "a", trial, row }])).toMatchObject({
        status: "interrupted",
        missing: ["b", "c"],
      });
      expect(() => capture.stop(2, "limit")).toThrow("authority");
      capture.stop(1, "target reached");
    }
    using automatic = new Capture(`${dir.path}/automatic.sqlite`, plan);
    const stopped = await runCohort(
      dir.path,
      automatic,
      plan.plan.batch.slots.map((_, index) => ({
        trial: sample(index),
        served: VERSION,
        rule: "identity" as const,
        hasInjection: false,
      })),
    );
    expect(stopped.outcome).toMatchObject({ status: "stopped", physical: 1 });
    expect(stopped.responses).toHaveLength(1);
    using reopened = new Capture(path, plan);
    expect(settle(reopened.read())).toMatchObject({ status: "stopped", physical: 1 });
    expect(() => reopened.begin([{ id: "b", trial: sample(2) }])).toThrow("Closed");
  },
  TIMEOUT_MS,
);
