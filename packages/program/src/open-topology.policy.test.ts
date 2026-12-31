import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import { scope } from "./capabilities.types.ts";
import { cap } from "./program.types.ts";
import {
  type Capability,
  type CheckObjective,
  compileReactions,
  type Endpoint,
  type ExtensionPort,
  type Policy,
  type ProgramPlan,
  type Source,
} from "./reactions.policy.ts";

const REQUESTS = 4;
const TIMER_MS = 50;
const ALT_TIMER_MS = 10;
const WAIT_MS = 40;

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
function parentOf(
  child: CheckObjective,
  actions: readonly string[] = child.endpoint?.actions ?? [],
): { readonly parent: ProgramPlan; readonly grant: ExtensionPort } {
  const grant: ExtensionPort = {
    id: "branch",
    isOpenTopology: true,
    child,
    actions,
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
  const child = compile("child", source, grant);
  expect(new Set(Object.keys(child.objective.contract?.effects ?? {}))).toEqual(
    new Set(["finish", "measure", "release"]),
  );
  expect(compile("link", parent, "branch", child)).toEqual(child);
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
  const inheriting = compile("child", choosing, grant);
  expect(inheriting.objective.policy?.visible).toEqual(["draft", "score"]);
  expect(compile("link", parent, "branch", inheriting)).toEqual(inheriting);
});

test("a child cannot change what the pinned policy shows or where a pinned route leads", () => {
  const { parent, grant } = parentOf(governed);
  const narrowed = compile("child", { ...choosing, policy: { ...policy, visible: ["score"] } }, grant);
  expect(() => compile("link", parent, "branch", narrowed)).toThrow("cannot alter pinned port policy");
  const rerouted = compile(
    "child",
    {
      ...choosing,
      routes: [
        { action: "keep", redirect: "discard" },
        { action: "drop", redirect: "store" },
      ],
    },
    grant,
  );
  expect(() => compile("link", parent, "branch", rerouted)).toThrow("cannot alter pinned port routes");
});

interface EnvelopeCapOverrides {
  readonly cmd?: readonly string[];
  readonly cwd?: string;
  readonly intervalMs?: number;
  readonly scope?: string;
  readonly keyField?: string;
  readonly lease?: "request" | "run";
  readonly hasAltScope?: boolean;
}

function capabilityChildCaps(overrides: EnvelopeCapOverrides): NonNullable<Source["caps"]> {
  const worker: Capability = {
    id: "worker",
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: endpoint("worker", ["finish"]),
  };
  const pool = cap.service("pool", {
    mode: "shared-service",
    revision: "r1",
    capacity: 1,
    queue: 0,
    actions: ["step"],
    ...(overrides.lease !== undefined && { lease: overrides.lease }),
  });
  const feed = cap.stream("feed", {
    source: "command",
    cmd: overrides.cmd ?? ["producer", "--json"],
    cwd: overrides.cwd ?? "/lab",
    events: ["job.ready"],
    scope: overrides.scope ?? "jobs",
    keyField: overrides.keyField ?? "jobId",
  });
  const pulse = cap.stream("pulse", {
    source: "timer",
    intervalMs: overrides.intervalMs ?? TIMER_MS,
    events: ["poll.tick"],
  });
  return [worker, pool, feed, pulse];
}

function capabilityChildSource(overrides: EnvelopeCapOverrides = {}): Source {
  const jobsScope = scope.keyed("jobs", {
    keyField: "jobId",
    policy: "replace-by-key",
    events: ["job.ready"],
  });
  const scopes = [jobsScope];
  if (overrides.hasAltScope === true) {
    scopes.push({ ...jobsScope, id: "altJobs" });
  }
  return {
    name: "streamed-child",
    timeoutMs: 100,
    limit: REQUESTS,
    initial: {},
    reducers: [],
    caps: capabilityChildCaps(overrides),
    scopes,
    effects: {
      "pool.step": { cap: "pool", input: {}, outcomes: { stepped: {} } },
      "worker.finish": { cap: "worker", input: {}, outcomes: { finished: {} } },
    },
    emits: { "job.ready": { jobId: "string" } },
    awakeables: { "poll.tick": {} },
    rules: [
      { id: "start", when: "program.started", intent: { kind: "request", action: "pool.step", reads: {} } },
      {
        id: "after-step",
        when: "stepped",
        wakes: ["poll.tick"],
        intent: {
          kind: "awakeable",
          port: "poll.tick",
          deadlineMs: WAIT_MS,
          onExpire: { kind: "stop", disposition: "failure" },
        },
      },
      { id: "on-tick", when: "poll.tick", intent: { kind: "request", action: "worker.finish", reads: {} } },
      { id: "on-job", when: "job.ready", intent: { kind: "request", action: "worker.finish", reads: {} } },
      { id: "done", when: "finished", intent: { kind: "stop", disposition: "success" } },
    ],
  };
}

test("a child cannot alter pinned stream parameters or service lease mode", () => {
  const granted = compile("program", capabilityChildSource());
  const { parent, grant } = parentOf(granted.objective, ["pool.step", "worker.finish"]);
  const matching = compile("child", capabilityChildSource({ lease: "run" }), grant);
  expect(compile("link", parent, "branch", matching)).toEqual(matching);

  const rejected = [
    { id: "feed", overrides: { cmd: ["producer", "--tampered"] } },
    { id: "feed", overrides: { cwd: "/tmp" } },
    { id: "pulse", overrides: { intervalMs: ALT_TIMER_MS } },
    { id: "feed", overrides: { scope: "altJobs", hasAltScope: true } },
    { id: "feed", overrides: { keyField: "otherId" } },
  ] satisfies readonly { readonly id: string; readonly overrides: EnvelopeCapOverrides }[];
  for (const candidate of rejected) {
    const tampered = compile("child", capabilityChildSource(candidate.overrides), grant);
    expect(() => compile("link", parent, "branch", tampered)).toThrow(
      `Stream capability ${candidate.id} alters pinned stream parameters`,
    );
  }
  const requestLeased = compile("child", capabilityChildSource({ lease: "request" }), grant);
  expect(() => compile("link", parent, "branch", requestLeased)).toThrow("alters pinned provider parameters");
  const requestGranted = compile("program", capabilityChildSource({ lease: "request" }));
  const requestPort = parentOf(requestGranted.objective, ["pool.step", "worker.finish"]);
  const runLeased = compile("child", capabilityChildSource(), requestPort.grant);
  expect(() => compile("link", requestPort.parent, "branch", runLeased)).toThrow(
    "Service capability pool alters pinned provider parameters",
  );
});
