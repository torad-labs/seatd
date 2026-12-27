import { cap } from "@seatd/program/capabilities";
import { on, program, spec } from "@seatd/program/program";
import {
  type CheckObjective,
  type Controller,
  compileProgram,
  type ReactionPlan,
} from "@seatd/program/reactions";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { Batches } from "../src/adapters/sqlite/batches.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { snapshot } from "./_program-session.ts";
import { peer } from "./_settlement-peer.ts";

const TIMEOUT_MS = 90_000;
const CLEANUP_MS = 30_000;
const CHILD_MS = 8000;
const CHILD_CLEANUP_MS = 3000;
const SCOPE = "proof";
const subject = "sample";

type ToolSettings = Required<Pick<CheckObjective, "caps" | "timeoutMs">>;

function toolSettings(home: string, gate: string): ToolSettings {
  let cleanupMs = CLEANUP_MS;
  let timeoutMs = TIMEOUT_MS;
  if (gate === "reject") {
    cleanupMs = CHILD_CLEANUP_MS;
    timeoutMs = CHILD_MS;
  }
  const tool = cap.endpoint("tool", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      template: {
        id: "tool",
        workspace: "isolated",
        cwd: home,
        argv: [process.execPath, peer, home, gate],
        adapter: "jsonl",
        io: "jsonl",
      },
      actions: ["measure", "grade", "release", "archiveProof"],
      catalog: { adapter: "seatd:jsonl", revision: "1" },
      cleanupMs,
    },
  });
  return { caps: [tool], timeoutMs };
}

function objectiveFor(
  home: string,
  gate: string,
  port?: string,
  child?: ReactionPlan,
): CheckObjective & ToolSettings {
  const rejected = gate === "reject";
  const { caps, timeoutMs } = toolSettings(home, gate);
  return {
    action: "tool.measure",
    timeoutMs,
    caps,
    ...(port !== undefined && { requires: [{ id: port, producer: port, generation: 1, after: [] }] }),
    ...(child &&
      port !== undefined && {
        extension: {
          maxDepth: 1,
          maxChildren: 1,
          maxProposals: 1,
          maxActions: 4,
          ports: [
            {
              id: port,
              child: child.objective,
              reserveMs: CHILD_CLEANUP_MS,
              actions: ["tool.measure", "tool.grade", "tool.release", "tool.archiveProof"],
            },
          ],
        },
      }),
    contract: spec({
      scope: SCOPE,
      proof: "grade.ok",
      limit: 4,
      effects: {
        "tool.measure": { input: {}, outcomes: { "measure.ok": {} } },
        "tool.grade": { input: {}, outcomes: { "grade.ok": {} } },
      },
      ...(rejected && { awakeables: { approval: {} } }),
    }),
  };
}

function reviewRules(gate: string): Controller[] {
  if (gate === "reject") {
    return [
      on({ id: "wait", when: "measure.ok" }, ({ awakeable, stop }) =>
        awakeable("approval", { deadlineMs: CHILD_MS, onExpire: stop("failure") }),
      ),
      on({ id: "review", when: "approval" }, ({ request }) => request("tool.grade", {})),
    ];
  }
  return [on({ id: "review", when: "measure.ok" }, ({ request }) => request("tool.grade", {}))];
}

function setup(home: string, gate: string, port?: string, child?: ReactionPlan): ReactionPlan {
  let hold = gate;
  if (gate === "no-finalizers") {
    hold = "grade";
  }
  const objective = objectiveFor(home, hold, port, child);
  const { caps } = objective;
  const withCleanup = on({ id: "start", when: "program.started" }, ({ request, onExit }) =>
    request(
      "tool.measure",
      {},
      {
        onExit: [onExit("tool.archiveProof", { cap: "tool" }), onExit("tool.release", { cap: "tool" })],
      },
    ),
  );
  let measure = withCleanup;
  if (gate === "no-finalizers") {
    measure = on({ id: "start", when: "program.started" }, ({ request }) => request("tool.measure", {}));
  }
  return compileProgram(
    program({
      name: "settlement",
      caps,
      initial: {},
      reducers: [],
      rules: [
        measure,
        ...reviewRules(gate),
        on({ id: "finish", when: "grade.ok" }, ({ stop }) => stop("success")),
      ],
    }),
    objective,
  );
}

function observation(id: string): {
  id: string;
  producer: string;
  generation: number;
  subject: string;
  reference: string;
  version: number;
  isPositive: boolean;
  sequence: number;
} {
  return {
    id,
    producer: id,
    generation: 1,
    subject,
    reference: "first",
    version: 1,
    isPositive: true,
    sequence: 1,
  };
}

async function applications(home: string, action: string): Promise<string[]> {
  const files = await Array.fromAsync(new Bun.Glob(`${action}-*.applied`).scan({ cwd: home }));
  return Promise.all(files.map((file) => Bun.file(`${home}/${file}`).text()));
}

function applied(home: string, action: string): Promise<string> {
  return changed(
    home,
    { signal: new AbortController().signal, deadline: Date.now() + TIMEOUT_MS },
    async () => {
      const [first] = await applications(home, action);
      return first;
    },
  );
}

type BatchRequest = Parameters<PlainDaemon["host"]["programs"]["batch"]>[0];
type Launch = Omit<BatchRequest, "batch"> & { subject: string };

function launch(id: string, plan: ReactionPlan): Launch {
  return {
    id,
    plan: JSON.parse(JSON.stringify(plan)),
    objective: JSON.parse(JSON.stringify(plan.objective)),
    subject,
  };
}

async function observed(
  daemon: PlainDaemon,
  id: string,
  target: "waiting" | "invalidated" | "proven" | "failed",
  isBatch = false,
): Promise<string> {
  const { root } = daemon.place;
  if (!isBatch && target === "invalidated") {
    return await changed(
      root,
      { signal: new AbortController().signal, deadline: Date.now() + TIMEOUT_MS },
      async () => {
        const { cut } = await snapshot(daemon, id);
        if (cut.disposition === "invalidated") {
          return id;
        }
      },
    );
  }
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  return await changed(
    root,
    { signal: new AbortController().signal, deadline: Date.now() + TIMEOUT_MS },
    () => Promise.resolve(matchingRun(store, id, target, isBatch)),
  );
}

function matchingRun(store: WorkflowStore, id: string, target: string, isBatch: boolean): string | undefined {
  let run = id;
  if (isBatch) {
    const slot = new Batches(store).read(id)?.slots[0];
    if (!slot) {
      return;
    }
    ({ run } = slot);
  }
  const journal = reactions(store);
  if (!journal.list().includes(run)) {
    return;
  }
  const { cut } = journal.read(run);
  if (cut.phase === target || cut.disposition === target || cut.cleanup === target) {
    return run;
  }
}

export { applications, applied, launch, observation, observed, setup, subject };
