import { expr } from "@seatd/program/expr";
import { on, program, reduce, spec } from "@seatd/program/program";
import {
  type CheckObjective,
  compileProgram,
  type Endpoint,
  type ProgramPlan,
} from "@seatd/program/reactions";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { type Link, Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { childResult } from "../run/child-result.policy.ts";
import { launch } from "../run/program.service.ts";
import { returnChild } from "./attachment-continuation.ts";

const PARENT_LIMIT = 64;
const EXTENSION_MAX_ACTIONS = 64;
const CHILD_WORST_CASE_LIMIT = 32;
const LIGHT_CHILD_ACTIONS = 4;
const SEQUENTIAL_WAVES = 5;
const DEFAULT_MAX_PROPOSALS = 8;
const TIGHT_MAX_PROPOSALS = 2;
const DEFAULT_MAX_CHILDREN = 8;
const ROOT_TIMEOUT_MS = 120_000;
const CHILD_TIMEOUT_MS = 15_000;
const RESERVE_MS = 1000;
const CLEANUP_MS = 100;

const toolEndpoint: Endpoint = {
  template: { id: "tool", workspace: "isolated", argv: ["tool"], adapter: "tool", cwd: "/tmp" },
  catalog: { adapter: "tool", revision: "1" },
  actions: ["probe"],
  cleanupMs: CLEANUP_MS,
};

function buildChildPlan(): ProgramPlan {
  const childSource = program({
    name: "bounded-worker",
    initial: { isDone: false },
    reducers: [reduce({ id: "recordStep", when: "probed" }, { isDone: "done" })],
    rules: [
      on({ id: "startProbe", when: "program.started" }, ({ request }) => request("probe", {})),
      on({ id: "continueOrStop", when: "probed" }, ({ match, request, stop }) =>
        match([
          { guard: expr.eq(expr.event("done"), expr.lit(true)), intent: stop("success") },
          { intent: request("probe", {}) },
        ]),
      ),
    ],
  });
  const childObjective: CheckObjective = {
    endpoint: toolEndpoint,
    action: "probe",
    timeoutMs: CHILD_TIMEOUT_MS,
    contract: spec({
      scope: "child-work",
      limit: CHILD_WORST_CASE_LIMIT,
      proof: "probed",
      effects: { probe: { input: {}, outcomes: { probed: { done: "boolean" } } } },
    }),
  };
  return compileProgram(childSource, childObjective);
}

function parentObjectiveFor(childPlan: ProgramPlan, maxProposals: number): CheckObjective {
  return {
    endpoint: toolEndpoint,
    action: "work",
    timeoutMs: ROOT_TIMEOUT_MS,
    contract: spec({
      scope: "parent-seq",
      limit: PARENT_LIMIT,
      proof: "childDone",
      effects: {
        probe: { input: {}, outcomes: { probed: { done: "boolean" } } },
        work: {
          input: { proposal: "string" },
          outcomes: { childDone: { child: "string" }, childRefused: { reason: "string" } },
        },
      },
    }),
    extension: {
      maxActions: EXTENSION_MAX_ACTIONS,
      maxChildren: DEFAULT_MAX_CHILDREN,
      maxProposals,
      maxDepth: 1,
      ports: [{ id: "work", child: childPlan.objective, actions: ["probe"], reserveMs: RESERVE_MS }],
    },
  };
}

function buildSequentialParentPlan(
  childPlan: ProgramPlan,
  options: { readonly targetWaves: number; readonly maxProposals?: number },
): ProgramPlan {
  const maxProposals = options.maxProposals ?? DEFAULT_MAX_PROPOSALS;
  const parentSource = program({
    name: "sequential-parent",
    initial: { completedWaves: 0, proposalJson: JSON.stringify(childPlan) },
    reducers: [
      reduce(
        { id: "countWave", when: "childDone" },
        {},
        { compute: { completedWaves: expr.add(expr.state("completedWaves"), expr.lit(1)) } },
      ),
    ],
    rules: [
      on({ id: "firstWave", when: "program.started", attaches: ["work"] }, ({ attach }) =>
        attach("work", { proposal: "proposalJson" }),
      ),
      on({ id: "nextOrFinish", when: "childDone", attaches: ["work"] }, ({ match, attach, stop }) =>
        match([
          {
            guard: expr.gte(expr.state("completedWaves"), expr.lit(options.targetWaves)),
            intent: stop("success"),
          },
          { intent: attach("work", { proposal: "proposalJson" }) },
        ]),
      ),
      on({ id: "onParentProbed", when: "probed" }, ({ stop }) => stop("failure")),
      on({ id: "onChildRefused", when: "childRefused" }, ({ request }) => request("probe", {})),
    ],
  });
  return compileProgram(parentSource, parentObjectiveFor(childPlan, maxProposals));
}

interface Harness {
  readonly store: WorkflowStore;
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
  readonly links: Links;
}

function createHarness(store: WorkflowStore): Harness {
  return {
    store,
    rows: new Endpoints(store),
    journal: new ReactionStore(store),
    links: new Links(store),
  };
}

function runChildProbeSteps(
  journal: ReactionStore,
  child: string,
  options: {
    readonly binding: ReturnType<typeof launch>["binding"];
    readonly actionsToConsume: number;
    readonly at: number;
  },
): void {
  for (let stepIndex = 1; stepIndex <= options.actionsToConsume; stepIndex += 1) {
    journal.commit(child, journal.read(child).revision, { at: options.at, input: { kind: "reduce" } });
    journal.commit(child, journal.read(child).revision, {
      at: options.at,
      input: { kind: "dispatch", binding: options.binding },
    });
    const activeRequest = journal.read(child).cut.request;
    if (!activeRequest) {
      throw new Error("Expected child probe request");
    }
    journal.commit(child, journal.read(child).revision, {
      at: options.at,
      input: {
        kind: "receipt",
        receipt: {
          request: activeRequest,
          application: `${child}:step-${stepIndex}`,
          outcome: "probed",
          fields: { done: stepIndex === options.actionsToConsume },
        },
      },
    });
  }
}

function executeChildRun(
  harness: Harness,
  link: Link,
  options: { readonly actionsToConsume: number; readonly isCleanSettlement: boolean },
): void {
  const { rows, journal } = harness;
  const { child, plan } = link;
  const at = Date.now();
  const admission = launch({ plan, run: child, input: "wave-unit" }, child);
  rows.save({
    run: child,
    plan,
    key: child,
    started: at,
    subject: "wave-unit",
    live: { binding: admission.binding, source: "host", child: 1, attempt: 1, episode: "ep-1", seat: child },
  });
  journal.admit(admission, at);
  runChildProbeSteps(journal, child, {
    binding: admission.binding,
    actionsToConsume: options.actionsToConsume,
    at,
  });

  const current = rows.read(child);
  if (!current) {
    throw new Error("Missing child endpoint row");
  }
  if (options.isCleanSettlement) {
    journal.commit(child, journal.read(child).revision, { at, input: { kind: "reduce" } });
    journal.commit(child, journal.read(child).revision, {
      at,
      input: { kind: "settleCleanup", result: "proven", isResultKept: true },
    });
    rows.save({ ...current, settled: true, isRetired: true });
    returnChild(harness, link, childResult(journal.read(child).cut));
    return;
  }
  rows.save({ ...current, settled: true, isRetired: false, fault: "Error: simulated child crash" });
  returnChild(harness, link, { status: "incomplete" });
}

export type { Harness };
export {
  buildChildPlan,
  buildSequentialParentPlan,
  CHILD_WORST_CASE_LIMIT,
  createHarness,
  executeChildRun,
  LIGHT_CHILD_ACTIONS,
  SEQUENTIAL_WAVES,
  TIGHT_MAX_PROPOSALS,
};
