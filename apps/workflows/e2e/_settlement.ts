import { cap } from "@seatd/program/capabilities";
import { on, program, spec } from "@seatd/program/program";
import { type CheckObjective, compileProgram, type ReactionPlan } from "@seatd/program/reactions";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { Batches } from "../src/adapters/sqlite/batches.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { peer } from "./_settlement-peer.ts";

const TIMEOUT_MS = 90_000;
const CLEANUP_MS = 30_000;
const CHILD_MS = 8_000;
const CHILD_CLEANUP_MS = 3000;
const SCOPE = "proof";
const subject = "sample";

function setup(home: string, gate: string, port?: string, child?: ReactionPlan): ReactionPlan {
  const rejected = gate === "reject";
  const tool = cap.endpoint("tool", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      template: {
        id: "tool", workspace: "isolated", cwd: home,
        argv: [process.execPath, peer, home, gate], adapter: "jsonl", io: "jsonl",
      },
      actions: ["measure", "grade", "release", "archiveProof"],
      catalog: { adapter: "seatd:jsonl", revision: "1" },
      cleanupMs: rejected ? CHILD_CLEANUP_MS : CLEANUP_MS,
    },
  });
  const caps = [tool];
  const objective: CheckObjective = {
    action: "tool.measure", timeoutMs: rejected ? CHILD_MS : TIMEOUT_MS, caps,
    ...(port && { requires: [{ id: port, producer: port, generation: 1, after: [] }] }),
    ...(child && port && {
      extension: {
        maxDepth: 1, maxChildren: 1, maxProposals: 1, maxActions: 4,
        ports: [{ id: port, child: child.objective, reserveMs: CHILD_CLEANUP_MS,
          actions: ["tool.measure", "tool.grade", "tool.release", "tool.archiveProof"] }],
      },
    }),
    contract: spec({
      scope: SCOPE, proof: "grade.ok", limit: 4,
      effects: {
        "tool.measure": { input: {}, outcomes: { "measure.ok": {} } },
        "tool.grade": { input: {}, outcomes: { "grade.ok": {} } },
      },
      ...(rejected && { awakeables: { approval: {} } }),
    }),
  };
  const measure = on({ id: "start", when: "program.started" }, ({ request, onExit }) =>
    request("tool.measure", {}, {
      onExit: [onExit("tool.archiveProof", { cap: "tool" }), onExit("tool.release", { cap: "tool" })],
    }),
  );
  const next = rejected ? [
    on({ id: "wait", when: "measure.ok" }, ({ awakeable, stop }) =>
      awakeable("approval", { deadlineMs: CHILD_MS, onExpire: stop("failure") })),
    on({ id: "review", when: "approval" }, ({ request }) => request("tool.grade", {})),
  ] : [
    on({ id: "review", when: "measure.ok" }, ({ request }) => request("tool.grade", {})),
  ];
  return compileProgram(program({
    name: "settlement", caps, initial: {}, reducers: [],
    rules: [measure, ...next, on({ id: "finish", when: "grade.ok" }, ({ stop }) => stop("success"))],
  }), objective);
}

function observation(id: string) {
  return { id, producer: id, generation: 1, subject, reference: "first", version: 1, isPositive: true, sequence: 1 };
}

async function applications(home: string, action: string): Promise<string[]> {
  const files = await Array.fromAsync(new Bun.Glob(action + "-*.applied").scan({ cwd: home }));
  return Promise.all(files.map(file => Bun.file(home + "/" + file).text()));
}

function applied(home: string, action: string): Promise<string> {
  return changed(home, { signal: new AbortController().signal, deadline: Date.now() + TIMEOUT_MS }, async () => {
    const [first] = await applications(home, action);
    return first;
  });
}

function launch(id: string, plan: ReactionPlan) {
  return { id, plan: JSON.parse(JSON.stringify(plan)), objective: JSON.parse(JSON.stringify(plan.objective)), subject };
}

async function observed(daemon: PlainDaemon, id: string, target: "waiting" | "invalidated" | "proven" | "failed", batch = false): Promise<string> {
  const { root } = daemon.place;
  using store = new WorkflowStore(root + "/workflows.sqlite");
  return await changed(root, { signal: new AbortController().signal, deadline: Date.now() + TIMEOUT_MS }, async () => {
    let run = id;
    if (batch) {
      const slot = new Batches(store).read(id)?.slots[0];
      if (!slot) return;
      run = slot.run;
    }
    const journal = reactions(store);
    if (!journal.list().includes(run)) return;
    const { cut } = journal.read(run);
    if (cut.phase === target || cut.disposition === target || cut.cleanup === target) return run;
  });
}

export { applications, applied, launch, observation, observed, setup, subject };
