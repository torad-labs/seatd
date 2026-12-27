import { expect, test } from "bun:test";
import { on, program } from "@seatd/program/program";
import { compileProgram, type ReactionPlan } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { launch } from "./program.service.ts";
import { advance, type History, initial } from "./reactions.policy.ts";
import type { Entry, Input } from "./reactions.types.ts";

const started = 100;
const timeoutMs = 5000;
const prepared = "Prepared";
const finished = "Finished";

function twoActions(): ReactionPlan {
  const service = {
    id: "disk",
    kind: "service",
    mode: "shared-service",
    revision: "1",
    capacity: 1,
    queue: 1,
    actions: ["prepare", "save"],
  } as const;
  const clusters = [
    { name: "job", caps: ["disk"], drainOrder: ["disk"], wires: [], budget: { maxActions: 2, timeoutMs } },
  ];
  return compileProgram(
    program({
      name: "snapshot",
      caps: [service],
      clusters,
      initial: {},
      reducers: [],
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) => request("disk.prepare", {})),
        on({ id: "save", when: prepared }, ({ request }) => request("disk.save", {})),
        on({ id: "end", when: finished }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps: [service],
      clusters,
      action: "disk.prepare",
      timeoutMs,
      contract: {
        scope: "job",
        limit: 2,
        proof: finished,
        effects: {
          "disk.prepare": { input: {}, outcomes: { [prepared]: {} } },
          "disk.save": { input: {}, outcomes: { [finished]: {} } },
        },
      },
    },
  );
}

// Before member accounting the root allowed both requests even with a one-action member.
function priorHistory(): History {
  const plan = twoActions();
  const live = launch({ plan, run: "shelf", input: "draft" }, "reader");
  const { clusterStartedAt: _start, ...root } = initial(live, started);
  const clusters = plan.clusters?.map((unit) => ({ ...unit, budget: { maxActions: 1, timeoutMs } })) ?? [];
  const objective = { ...plan.objective, clusters };
  const admission = { ...live, objective, plan: { ...plan, clusters, objective } };
  const entries: Entry[] = [];
  function record(input: Input): Entry {
    const step = { input, seq: entries.length + 1, at: started };
    const cut = advance(admission, entries.at(-1)?.cut ?? root, step);
    const entry = { ...step, cut };
    entries.push(entry);
    return entry;
  }
  for (const outcome of [prepared, finished]) {
    record({ kind: "reduce" });
    const { request } = record({ kind: "dispatch", binding: admission.binding }).cut;
    if (!request) {
      throw new Error("Missing historical dispatch");
    }
    record({ kind: "receipt", receipt: { request, application: outcome, outcome, fields: {} } });
  }
  record({ kind: "reduce" });
  return { admission, started, entries, clusterThrough: entries.length };
}

test("a root-only journal can replay its pinned two-step proof but cannot be admitted today", async () => {
  using dir = replayDirectory();
  const history = priorHistory();
  const plan = `${dir.path}/plan.json`;
  const trace = `${dir.path}/trace.json`;
  const cli = [process.execPath, "--no-install", `${import.meta.dir}/../main.ts`, "client"];
  await Bun.write(plan, JSON.stringify(history.admission.plan));
  await Bun.write(trace, JSON.stringify(history));
  const check = Bun.spawnSync([...cli, "check", plan]);
  expect(check.success).toBe(false);
  expect(check.stderr.toString()).toContain("CLUSTER_BUDGET");
  const result = Bun.spawnSync([...cli, "replay", plan, trace]);
  expect(result.stderr.toString()).toBe("");
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ phase: "closed", disposition: "success" });
  await Bun.write(trace, JSON.stringify({ ...history, clusterThrough: history.entries.length + 1 }));
  expect(Bun.spawnSync([...cli, "replay", plan, trace]).stderr.toString()).toContain(
    "Invalid historical cluster prefix",
  );
});
