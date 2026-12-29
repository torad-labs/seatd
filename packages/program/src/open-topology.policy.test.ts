import { expect, test } from "bun:test";
import {
  type CheckObjective,
  compileOpenTopologySource,
  compileReactions,
  type Endpoint,
  type ExtensionPort,
  type Policy,
  type ProgramPlan,
  type Source,
  verifyLink,
} from "./reactions.policy.ts";

const REQUESTS = 4;

function endpoint(id: string, actions: readonly string[]): Endpoint {
  return {
    template: { id, cwd: "/lab", workspace: "isolated", argv: [id], adapter: "lab" },
    catalog: { adapter: "lab", revision: "r1" },
    actions,
    cleanupMs: 10,
  };
}

/** What a port grants its child: a first `measure`, and these actions with the one outcome each ends in. */
function envelopeOf(outcomes: Readonly<Record<string, string>>): CheckObjective {
  const effects = Object.fromEntries(
    Object.entries({ measure: "measured", ...outcomes }).map(([action, outcome]) => [
      action,
      { input: {}, outcomes: { [outcome]: {} } },
    ]),
  );
  return {
    action: "measure",
    timeoutMs: 100,
    endpoint: endpoint("worker", Object.keys(effects)),
    contract: { scope: "trial", limit: REQUESTS, proof: "finished", effects },
  };
}

/** A parent whose open port pins `child`, and the grant a child is compiled against. */
function parentOf(child: CheckObjective): { readonly parent: ProgramPlan; readonly grant: ExtensionPort } {
  const grant: ExtensionPort = {
    id: "branch",
    isOpenTopology: true,
    child,
    actions: child.endpoint?.actions ?? [],
    reserveMs: 20,
  };
  const parent = compileReactions(
    "lab",
    [
      { id: "open", when: "program.started", intent: "inspect" },
      { id: "pass", when: "check.passed", intent: "success" },
      { id: "fail", when: "check.failed", intent: "failure" },
      { id: "lost", when: "check.unknown", intent: "uncertain" },
      { id: "late", when: "check.expired", intent: "expired" },
    ],
    {
      objective: {
        action: "inspect",
        timeoutMs: 130,
        endpoint: endpoint("reader", ["inspect"]),
        requires: [{ id: "branch", producer: "branch", generation: 1, after: [] }],
        extension: { maxActions: REQUESTS, maxChildren: 1, maxDepth: 1, maxProposals: 1, ports: [grant] },
      },
    },
  );
  return { parent, grant };
}

test("a child inherits a granted action that it requests only when a wait expires", () => {
  const source: Source = {
    name: "waiting",
    initial: {},
    reducers: [],
    awakeables: { reviewed: {} },
    rules: [
      { id: "start", when: "program.started", intent: { kind: "request", action: "measure", reads: {} } },
      {
        id: "wait",
        when: "measured",
        intent: {
          kind: "awakeable",
          port: "reviewed",
          deadlineMs: 10,
          onExpire: { kind: "request", action: "release", reads: {} },
        },
      },
      { id: "reviewed", when: "reviewed", intent: { kind: "request", action: "finish", reads: {} } },
      { id: "released", when: "released", intent: { kind: "stop", disposition: "failure" } },
      { id: "done", when: "finished", intent: { kind: "stop", disposition: "success" } },
    ],
  };
  const { parent, grant } = parentOf(envelopeOf({ release: "released", finish: "finished" }));
  const child = compileOpenTopologySource(source, grant);
  expect(Object.keys(child.objective.contract?.effects ?? {}).toSorted()).toEqual([
    "finish",
    "measure",
    "release",
  ]);
  expect(verifyLink(parent, "branch", child)).toEqual(child);
});

const policy: Policy = {
  mode: "model",
  limit: 1,
  visible: ["score", "draft"],
  checkpoint: "student-1",
  role: "student",
  rule: "pick",
};
const governed: CheckObjective = {
  ...envelopeOf({
    keep: "settled",
    store: "settled",
    drop: "settled",
    discard: "settled",
    finish: "finished",
  }),
  policy,
  routes: [
    { action: "keep", intercept: "store" },
    { redirect: "discard", action: "drop" },
  ],
};
const choosing: Source = {
  name: "choosing",
  initial: { score: 0, draft: "" },
  reducers: [],
  effects: {
    store: { input: {}, outcomes: { settled: {} } },
    discard: { input: {}, outcomes: { settled: {} } },
  },
  rules: [
    { id: "start", when: "program.started", intent: { kind: "request", action: "measure", reads: {} } },
    {
      id: "pick",
      when: "measured",
      intent: {
        kind: "choose",
        port: "verdict",
        context: ["score"],
        options: {
          keep: { kind: "request", action: "keep", reads: {} },
          drop: { kind: "request", action: "drop", reads: {} },
        },
      },
    },
    { id: "settle", when: "settled", intent: { kind: "request", action: "finish", reads: {} } },
    { id: "done", when: "finished", intent: { kind: "stop", disposition: "success" } },
  ],
};

test("a child satisfies a pinned policy and routes in whatever order and form the port wrote them", () => {
  const { parent, grant } = parentOf(governed);
  const inheriting = compileOpenTopologySource(choosing, grant);
  expect(inheriting.objective.policy?.visible).toEqual(["draft", "score"]);
  expect(verifyLink(parent, "branch", inheriting)).toEqual(inheriting);
});

test("a child cannot change what the pinned policy shows or where a pinned route leads", () => {
  const { parent, grant } = parentOf(governed);
  const narrowed = compileOpenTopologySource(
    { ...choosing, policy: { ...policy, visible: ["score"] } },
    grant,
  );
  expect(() => verifyLink(parent, "branch", narrowed)).toThrow("cannot alter pinned port policy");
  const rerouted = compileOpenTopologySource(
    {
      ...choosing,
      routes: [
        { action: "keep", redirect: "discard" },
        { action: "drop", redirect: "store" },
      ],
    },
    grant,
  );
  expect(() => verifyLink(parent, "branch", rerouted)).toThrow("cannot alter pinned port routes");
});
