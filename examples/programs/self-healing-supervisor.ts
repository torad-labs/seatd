/**
 * Reference zero-cap `mode: "service"` self-healing supervisor:
 * - Zero capabilities of its own (no dummy `cap.stream` timer required): the parent owns only its
 *   `extension` declaration built via `childPort(...)` and `extensionBudget(...)`.
 * - Runs indefinitely across service epochs: `limit: 2` paired with `count: 2` rolls settled child
 *   escrow automatically at every epoch boundary (including after child crashes), while keeping
 *   every historical link in `extension_links` / `extension_history` for audit and keeping any
 *   still-running child charged.
 * - Parameterizes each child respawn via `instantiate(keeperProgram, { generation })` with zero
 *   `__source_*` stripping or manual JSON string concatenation.
 * - The child worker demonstrates `cap.service({ lease: "request" })` with opt-in `onProviderLost`
 *   + declarative `retry`, an `onExit` `lateReads` lease hand-back (with an explicit idempotent
 *   empty-lease contract because `lateReads` evaluates at drain time, not as an acquisition
 *   predicate), a reachable `"retired"` cycle status, and a sealed `spec` invariant.
 *
 * Verify with: `seatd check examples/programs/self-healing-supervisor.ts`
 */
import {
  attach,
  cap,
  childPort,
  delay,
  extensionBudget,
  instantiate,
  on,
  port,
  program,
  reduce,
  spec,
  stop,
} from "@seatd/program";

const WORKSPACE = "/workspace/research-supervisor";
const KEEPER_TIMEOUT_MS = 1_800_000;
const SUPERVISOR_TIMEOUT_MS = 3_600_000;

// Shared state store borrowed per request; tolerates provider restarts via onProviderLost + retry.
// Contract note: `releaseLease` MUST be idempotent and treat `leaseId === ""` (when `claimLease`
// returned `QueueEmpty` / `QueueRetired` / `StoreLost` or `OutcomeCommitted` already cleared the
// active lease) as a harmless `LeaseReleased` no-op, because `onExit` `lateReads` resolves at drain
// time rather than acting as a conditional acquisition predicate.
const stateStore = cap.service("research-store", {
  access: "shared",
  lease: "request",
  revision: "store-v1",
  cmd: ["bun", "research-store.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  capacity: 4,
  queue: 16,
  actions: {
    claimLease: {
      input: { generation: "number", subject: "string" },
      outcomes: {
        LeaseClaimed: { leaseId: "string", taskId: "string", payloadJson: "string" },
        QueueEmpty: { nextCheckMs: "number" },
        QueueRetired: { reason: "string" },
        StoreLost: { providerLost: "boolean", reason: "string" },
      },
      onProviderLost: "StoreLost",
      retry: { maxAttempts: 3, backoffMs: 1_000, multiplier: 2, retryOutcomes: ["StoreLost"] },
    },
    commitOutcome: {
      input: { leaseId: "string", taskId: "string", summary: "string", passed: "boolean" },
      outcomes: {
        OutcomeCommitted: { taskId: "string", verifiedCount: "number" },
        StoreLost: { providerLost: "boolean", reason: "string" },
      },
      onProviderLost: "StoreLost",
      retry: { maxAttempts: 3, backoffMs: 1_000, multiplier: 2, retryOutcomes: ["StoreLost"] },
    },
    releaseLease: {
      input: { leaseId: "string" },
      outcomes: {
        LeaseReleased: {},
        StoreLost: { providerLost: "boolean", reason: "string" },
      },
      onProviderLost: "StoreLost",
      retry: { maxAttempts: 3, backoffMs: 1_000, multiplier: 2, retryOutcomes: ["StoreLost"] },
    },
  },
});

const runner = cap.program("experiment-runner", {
  cmd: ["bun", "run-experiment.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  cleanupMs: 5_000,
  actions: {
    execute: {
      input: { taskId: "string", payloadJson: "string" },
      outcomes: {
        ExperimentDone: { summary: "string", passed: "boolean" },
        ExperimentFailed: { reason: "string" },
      },
      retry: { maxAttempts: 2, backoffMs: 2_000, retryOutcomes: ["ExperimentFailed"] },
    },
  },
});

const commitGuard = spec("must-commit-before-success", {
  isSealed: true,
  observes: ["LeaseClaimed", "OutcomeCommitted", "QueueEmpty", "QueueRetired"],
  state: {},
  initial: "idle",
  successStates: ["settled"],
  states: {
    idle: {
      kind: "cold",
      on: { LeaseClaimed: "leased", QueueEmpty: "settled", QueueRetired: "settled" },
    },
    leased: {
      kind: "hot",
      on: { OutcomeCommitted: "settled" },
    },
    settled: { kind: "cold" },
  },
});

const keeperInitial = {
  generation: 1,
  activeLease: "",
  activeTask: "",
};

const keeperProgram = program({
  name: "research-keeper",
  caps: [stateStore, runner],
  specs: [commitGuard],
  limit: 12,
  timeoutMs: KEEPER_TIMEOUT_MS,
  initial: keeperInitial,
  rules: [
    on<unknown, typeof keeperInitial>(
      {
        when: "program.started",
        reads: ["generation", "activeLease"],
        requests: [stateStore.actions.claimLease, stateStore.actions.releaseLease],
      },
      (start, ctx) =>
        stateStore.actions.claimLease(
          { generation: ctx.state.generation, subject: start.subject },
          {
            onExit: [
              stateStore.actions.releaseLease({}, { lateReads: { leaseId: "activeLease" } }),
            ],
          },
        ),
    ),
    reduce<
      { leaseId: string; taskId: string; payloadJson: string },
      typeof keeperInitial
    >(stateStore.ports.LeaseClaimed, (_, ev) => ({
      activeLease: ev.leaseId,
      activeTask: ev.taskId,
    })),
    on({ when: stateStore.ports.LeaseClaimed, requests: [runner.actions.execute] }, (ev) =>
      runner.actions.execute({ taskId: ev.taskId, payloadJson: ev.payloadJson }),
    ),
    on({ when: stateStore.ports.QueueEmpty, stops: ["success"] }, () =>
      stop("success", { cycleStatus: "idle" }),
    ),
    on({ when: stateStore.ports.QueueRetired, stops: ["success"] }, () =>
      stop("success", { cycleStatus: "retired" }),
    ),
    on<
      { summary: string; passed: boolean },
      typeof keeperInitial
    >(
      {
        when: runner.ports.ExperimentDone,
        reads: ["activeLease", "activeTask"],
        requests: [stateStore.actions.commitOutcome],
      },
      (ev, ctx) =>
        stateStore.actions.commitOutcome({
          leaseId: ctx.state.activeLease,
          taskId: ctx.state.activeTask,
          summary: ev.summary,
          passed: ev.passed,
        }),
    ),
    // Clear activeLease on commit so onExit's lateReads sends "" (harmless no-op) on clean exit,
    // while any crash before commit still drains the real activeLease.
    reduce<{ taskId: string; verifiedCount: number }, typeof keeperInitial>(
      stateStore.ports.OutcomeCommitted,
      () => ({
        activeLease: "",
        activeTask: "",
      }),
    ),
    on({ when: stateStore.ports.OutcomeCommitted, stops: ["success"] }, (ev) =>
      stop("success", { cycleStatus: "committed", taskId: ev.taskId }),
    ),
    on({ when: runner.ports.ExperimentFailed, stops: ["failure"] }, () => stop("failure")),
    on({ when: stateStore.ports.StoreLost, stops: ["failure"] }, () => stop("failure")),
  ],
});

const KeeperPort = port<{ proposal: string }>("keeper", { proposal: "string" });
const KeeperReturned = port<{ child: string; cycleStatus: string }>("keeperReturned", {
  child: "string",
  cycleStatus: "string",
});
const KeeperBroke = port<{ reason: string }>("keeperBroke", { reason: "string" });

const keeperExtensionPort = childPort("keeper", keeperProgram, { reserveMs: 5_000 });

const supervisorInitial = {
  generation: 1,
  consecutiveCrashes: 0,
  maxConsecutiveCrashes: 5,
  totalCycles: 0,
};

export default program({
  name: "self-healing-supervisor",
  mode: "service",
  // Zero capabilities: pure orchestrator driving its child through extension ports.
  // limit: 2 matches count: 2 so settled child escrow rolls cleanly every service epoch.
  limit: 2,
  timeoutMs: SUPERVISOR_TIMEOUT_MS,
  extension: extensionBudget([{ port: keeperExtensionPort, count: 2 }]),
  effects: {
    keeper: {
      input: KeeperPort.schema,
      outcomes: {
        keeperReturned: KeeperReturned.schema,
        keeperBroke: KeeperBroke.schema,
      },
    },
  },
  initial: supervisorInitial,
  rules: [
    on<unknown, typeof supervisorInitial>(
      { when: "program.started", reads: ["generation"], attaches: [KeeperPort] },
      (_, ctx) =>
        attach(KeeperPort, {
          proposal: instantiate(keeperProgram, { generation: ctx.state.generation }),
        }),
    ),
    reduce<{ child: string; cycleStatus: string }, typeof supervisorInitial>(KeeperReturned, (state) => ({
      generation: state.generation + 1,
      consecutiveCrashes: 0,
      totalCycles: state.totalCycles + 1,
    })),
    reduce<{ reason: string }, typeof supervisorInitial>(KeeperBroke, (state) => ({
      generation: state.generation + 1,
      consecutiveCrashes: state.consecutiveCrashes + 1,
      totalCycles: state.totalCycles + 1,
    })),
    on<{ child: string; cycleStatus: string }, typeof supervisorInitial>(
      { when: KeeperReturned, reads: ["generation", "totalCycles"], attaches: [KeeperPort], stops: ["success"] },
      (ev, ctx) =>
        ev.cycleStatus === "retired"
          ? stop("success", { totalCycles: ctx.state.totalCycles })
          : delay(
              "1m",
              attach(KeeperPort, {
                proposal: instantiate(keeperProgram, { generation: ctx.state.generation }),
              }),
            ),
    ),
    on<{ reason: string }, typeof supervisorInitial>(
      {
        when: KeeperBroke,
        reads: ["generation", "consecutiveCrashes", "maxConsecutiveCrashes"],
        attaches: [KeeperPort],
        stops: ["failure"],
      },
      (_, ctx) =>
        ctx.state.consecutiveCrashes >= ctx.state.maxConsecutiveCrashes
          ? stop("failure")
          : delay(
              "15s",
              attach(KeeperPort, {
                proposal: instantiate(keeperProgram, { generation: ctx.state.generation }),
              }),
            ),
    ),
  ],
});
