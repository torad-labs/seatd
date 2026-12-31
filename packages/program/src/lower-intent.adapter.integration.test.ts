import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildProgram, buildSource } from "./compiler.adapter.ts";
import { compose, fragment } from "./fragments.ts";
import type { ProgramPlan, Source } from "./program.types.ts";
import { compileProgram, verifyReactions } from "./reactions.policy.ts";

const DELAYED_POLLER_SOURCE = `import { callerAction, delay, emit, on, port, program, reduce, stop } from "@seatd/program";
const PollTick = port<{ attempt: number }>("PollTick", { attempt: "number" });
const PollPending = port<{ attempt: number }>("PollPending", { attempt: "number" });
const PollReady = port<{ output: string }>("PollReady", { output: "string" });
const checkStatus = callerAction("checkStatus", { attempt: "number" });

export default program({
  name: "delayed-poller",
  limit: 6,
  timeoutMs: 120_000,
  effects: {
    checkStatus: {
      caller: true,
      input: { attempt: "number" },
      outcomes: { PollPending: PollPending.schema, PollReady: PollReady.schema },
    },
  },
  initial: { attempts: 0 },
  reducers: [reduce(PollPending, (_state, ev) => ({ attempts: ev.attempt }))],
  rules: [
    on({ when: "program.started", emits: [PollTick] }, () => delay(250, emit(PollTick, { attempt: 1 }))),
    on({ when: PollTick, requests: [checkStatus] }, (ev) => checkStatus({ attempt: ev.attempt })),
    on({ when: PollPending, emits: [PollTick], stops: ["failure"] }, (_ev, ctx) =>
      ctx.state.attempts < 3
        ? delay("2s", emit(PollTick, { attempt: ctx.state.attempts + 1 }))
        : stop("failure"),
    ),
    on({ when: PollReady, stops: ["success"] }, (ev) =>
      delay("1s", stop("success", { output: ev.output })),
    ),
  ],
});`;

test("delay(duration, exitIntent) lowers ms numbers and s/m/h literals without dummy awakeable ports and qualifies across fragments", async () => {
  const { plan, rawSource } = await withTree(
    { "poller.ts": DELAYED_POLLER_SOURCE },
    async (tree: string): Promise<{ readonly plan: ProgramPlan; readonly rawSource: Source }> => {
      const builtPlan = await buildProgram(`${tree}/poller.ts`);
      const builtRaw: Source = JSON.parse(JSON.stringify(await buildSource(`${tree}/poller.ts`)));
      return { plan: builtPlan, rawSource: builtRaw };
    },
  );

  expect(plan.objective.contract?.awakeables).toBeUndefined();
  expect(plan.bank["program.started"]?.intent).toEqual({
    kind: "awakeable",
    isTimer: true,
    port: "check.timer",
    deadlineMs: 250,
    onExpire: {
      kind: "emit",
      port: "PollTick",
      payload: { attempt: { op: "lit", value: 1 } },
    },
  });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);

  const composed = compose("host", [fragment("poller", rawSource)], { terminals: ["poller"] });
  const composedPlan = compileProgram(composed);
  expect(composedPlan.bank.PollPending).toMatchObject({
    reads: ["poller.attempts"],
  });
});

const ZERO_DELAY_SOURCE = `import { callerAction, delay, on, program, stop } from "@seatd/program";
const act = callerAction("act", {});
export default program({
  name: "bad-delay",
  effects: { act: { caller: true, input: {}, outcomes: { Done: {} } } },
  rules: [
    on({ when: "program.started", requests: [act] }, () => delay(0, act({}))),
    on({ when: "Done", stops: ["success"] }, () => stop("success")),
  ],
});`;

const UNCERTIFIED_DELAY_SOURCE = `import { callerAction, delay, emit, on, port, program, stop } from "@seatd/program";
const Shortcut = port("Shortcut", {});
const act = callerAction("act", {});
export default program({
  name: "uncertified-delay",
  effects: { act: { caller: true, input: {}, outcomes: { Done: {} } } },
  rules: [
    on({ when: "program.started", emits: [Shortcut], requests: [act] }, (ev) =>
      ev.subject === "skip" ? delay("5s", emit(Shortcut, {})) : act({}),
    ),
    on({ when: Shortcut, stops: ["success"] }, () => stop("success")),
    on({ when: "Done", stops: ["success"] }, () => stop("success")),
  ],
});`;

const RECEIPT_BYPASS_SOURCE = `import { callerAction, delay, on, program, stop } from "@seatd/program";
const verify = callerAction("verify", {});
const finish = callerAction("finish", {});
export default program({
  name: "delay-receipt-bypass",
  requiredReceipts: [{ action: "verify", outcome: "Verified" }],
  effects: {
    verify: { caller: true, input: {}, outcomes: { Verified: {} } },
    finish: { caller: true, input: {}, outcomes: { Finished: {} } },
  },
  rules: [
    on({ when: "program.started", requests: [verify, finish] }, (ev) =>
      ev.subject === "skip" ? finish({}) : verify({}),
    ),
    on({ when: "Verified", requests: [finish] }, () => finish({})),
    on({ when: "Finished", stops: ["success"] }, () => delay("1s", stop("success"))),
  ],
});`;

test("delay rejects non-positive durations, uncertified startup success, and requiredReceipt bypasses", async () => {
  await expect(
    withTree({ "zero.ts": ZERO_DELAY_SOURCE }, (tree: string) => buildProgram(`${tree}/zero.ts`)),
  ).rejects.toThrow("expected finite positive delay");
  await expect(
    withTree({ "uncertified.ts": UNCERTIFIED_DELAY_SOURCE }, (tree: string) =>
      buildProgram(`${tree}/uncertified.ts`),
    ),
  ).rejects.toThrow("program.started → Shortcut: missing independent proof");
  await expect(
    withTree({ "bypass.ts": RECEIPT_BYPASS_SOURCE }, (tree: string) => buildProgram(`${tree}/bypass.ts`)),
  ).rejects.toThrow("MISSING_RECEIPT");
});

const LATE_READS_LOWER_SOURCE = `import { cap, on, port, program, reduce, stop } from "@seatd/program";
const LeaseAcquired = port<{ leaseId: string }>("LeaseAcquired", { leaseId: "string" });
const Gpu = cap.program("gpu", {
  cmd: ["gpu-tool"],
  io: "jsonl",
  cwd: "/tmp",
  actions: {
    acquire: { input: { pool: "string" }, outcomes: { LeaseAcquired: LeaseAcquired.schema } },
    release: { input: { leaseId: "string", pool: "string" }, outcomes: { Released: {} } },
  },
});

export default program({
  name: "gpu-lease",
  caps: [Gpu],
  initial: { poolName: "h100", activeLease: "" },
  reducers: [reduce(LeaseAcquired, (_state, ev) => ({ activeLease: ev.leaseId }))],
  rules: [
    on(
      { when: "program.started", reads: ["poolName", "activeLease"], requests: [Gpu.actions.acquire, Gpu.actions.release] },
      (_ev, ctx) =>
        Gpu.actions.acquire(
          { pool: ctx.state.poolName },
          {
            onExit: [
              Gpu.actions.release({}, { reads: { pool: "poolName" }, lateReads: { leaseId: "activeLease" } }),
            ],
          },
        ),
    ),
    on({ when: LeaseAcquired, stops: ["success"] }, () => stop("success")),
  ],
});`;

test("AST-lowered onExit supports lateReads and qualifies lateReads across composed fragments", async () => {
  const { plan, rawSource } = await withTree(
    { "gpu.ts": LATE_READS_LOWER_SOURCE },
    async (tree: string): Promise<{ readonly plan: ProgramPlan; readonly rawSource: Source }> => {
      const builtPlan = await buildProgram(`${tree}/gpu.ts`);
      const builtRaw: Source = JSON.parse(JSON.stringify(await buildSource(`${tree}/gpu.ts`)));
      return { plan: builtPlan, rawSource: builtRaw };
    },
  );
  expect(plan.bank["program.started"]?.intent).toMatchObject({
    kind: "request",
    action: "gpu.acquire",
    onExit: [
      {
        action: "gpu.release",
        cap: "gpu",
        reads: { pool: "poolName" },
        lateReads: { leaseId: "activeLease" },
      },
    ],
  });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);

  const invalid = LATE_READS_LOWER_SOURCE.replace(
    'reads: ["poolName", "activeLease"]',
    'reads: ["poolName"]',
  );
  await expect(
    withTree({ "gpu.ts": invalid }, (tree: string) => buildProgram(`${tree}/gpu.ts`)),
  ).rejects.toThrow("undeclared or sealed state read");
  const composed = compose("host", [fragment("worker", rawSource)], { terminals: ["worker"] });
  const composedPlan = compileProgram(composed);
  expect(composedPlan.bank["program.started"]?.intent).toMatchObject({
    onExit: [
      {
        action: "gpu.release",
        reads: { pool: "worker.poolName" },
        lateReads: { leaseId: "worker.activeLease" },
      },
    ],
  });
});

const CLUSTER_SANDBOX_SOURCE = `import { cap, cluster, on, program, stop } from "@seatd/program";
const Tool = cap.program("tool", {
  cmd: ["python3", "step.py"],
  io: "jsonl",
  cwd: "/workspace",
  actions: { run: { input: {}, outcomes: { ToolDone: {} } } },
});
const Reviewer = cap.agent("reviewer", {
  provider: "claude",
  cwd: "/workspace",
  actions: { review: { input: { brief: "string" }, outcomes: { Reviewed: {}, ReviewFailed: {} } } },
});
const Custom = cap.program("custom", {
  cmd: ["python3", "custom.py"],
  io: "jsonl",
  cwd: "/workspace",
  sandbox: { profile: "strict-custom", deniedPaths: ["/secrets"] },
  actions: { check: { input: {}, outcomes: { CustomDone: {} } } },
});
const SiblingTool = cap.program("otherTool", {
  cmd: ["python3", "other.py"],
  io: "jsonl",
  cwd: "/workspace",
  actions: { noop: { input: {}, outcomes: { OtherDone: {} } } },
});

const TrainCluster = cluster("train", {
  sandbox: { profile: "cluster-default", readOnlyPaths: ["/datasets"], deniedPaths: ["/etc/shadow"] },
  seats: { tool: Tool, reviewer: Reviewer, custom: Custom },
  budget: { maxActions: 8, maxWallMs: 10_000 },
  rules: [
    on({ when: "program.started", requests: [Tool.actions.run, Custom.actions.check] }, () =>
      Tool.actions.run({}, { onExit: [Custom.actions.check({})] }),
    ),
    on({ when: "ToolDone", requests: [Reviewer.actions.review] }, () =>
      Reviewer.actions.review({ brief: "audit" }),
    ),
    on({ when: "ReviewFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});

const SiblingCluster = cluster("sibling", {
  sandbox: { profile: "sibling-sandbox", network: "inherit" },
  seats: { otherTool: SiblingTool },
  budget: { maxActions: 4, maxWallMs: 5000 },
  rules: [
    on({ when: "Reviewed", requests: [SiblingTool.actions.noop] }, () => SiblingTool.actions.noop({})),
    on({ when: "OtherDone", stops: ["success"] }, () => stop("success")),
  ],
});

export default program({
  name: "sandboxed-clusters",
  clusters: [TrainCluster, SiblingCluster],
  rules: [],
});`;

test("ProgramCluster sandbox defaults inherit onto cap.program and cap.agent seats across sibling clusters", async () => {
  const plan = await withTree({ "clusters.ts": CLUSTER_SANDBOX_SOURCE }, (tree: string) =>
    buildProgram(`${tree}/clusters.ts`),
  );
  const byId = new Map((plan.caps ?? []).map((entry) => [entry.id, entry]));
  const confinementOf = (id: string): unknown => {
    const found = byId.get(id);
    if (found !== undefined && "endpoint" in found) {
      return found.endpoint?.confinement;
    }
    return undefined;
  };
  expect(confinementOf("tool")).toEqual({
    provider: "isolate",
    profile: "cluster-default",
    deniedPaths: ["/etc/shadow"],
    readOnlyPaths: ["/datasets"],
  });
  expect(confinementOf("reviewer")).toEqual({
    provider: "isolate",
    profile: "cluster-default",
    deniedPaths: ["/etc/shadow"],
    readOnlyPaths: ["/datasets"],
  });
  expect(confinementOf("custom")).toEqual({
    provider: "isolate",
    profile: "strict-custom",
    deniedPaths: ["/secrets"],
  });
  expect(confinementOf("otherTool")).toEqual({
    provider: "isolate",
    profile: "sibling-sandbox",
    network: "inherit",
  });
});
