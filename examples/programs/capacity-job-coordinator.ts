/**
 * Reference multi-service capacity-governed wave coordinator & external job bridge:
 * - Borrows logical worker capacity from a shared `cap.service({ lease: "request" })` governor
 *   with `onProviderLost` + declarative `retry`. Explicitly returns the logical grant as soon as
 *   the wave settles (before submitting the external job or entering external approval), while
 *   keeping an idempotent `onExit` `lateReads` returnGrant finalizer as a crash safety net.
 * - Fans out the caller's own `targets` via `childPort(...)`, `extensionBudget([{ port, maxBatchSlots }])`,
 *   `instantiate(...)`, and `batchFrom(ctx.state.targets, { capacity: ev.workers })`.
 * - Subscribes to a `cap.stream({ source: "command" })` numbered job event feed routed into a
 *   `scope.keyed({ policy: "reject-duplicate" })` using composite keys (`${workId}/${seq}:ended` vs
 *   `${workId}/${seq}:results`) so late artifact digests never collide with job completion.
 * - Performs a single `waitingResults` -> `awaitingApproval` transition only on a complete result
 *   matching `activeWorkId`; ignores incomplete, foreign-workId, duplicate, and premature feed
 *   deliveries without opening duplicate approval awakeables, and binds `PromoteApproved` to the
 *   exact `(workId, resultsDigest)` pair.
 * - Enforces two `isSealed: true` constitutional monitors:
 *   1. `sealed-capacity-lifecycle`: any granted capacity must finish its wave and return the grant.
 *   2. `sealed-promotion-audit`: promotion must match the submitted `workId`, its completed
 *      `resultsDigest`, and an explicit approval for that exact pair.
 *
 * Verify with: `seatd check examples/programs/capacity-job-coordinator.ts`
 */
import {
  attach,
  awakeable,
  batchFrom,
  cap,
  childPort,
  delay,
  extensionBudget,
  instantiate,
  on,
  port,
  program,
  reduce,
  scope,
  spec,
  stop,
} from "@seatd/program";

const WORKSPACE = "/workspace/capacity-coordinator";
const WORKER_TIMEOUT_MS = 600_000;
const COORDINATOR_TIMEOUT_MS = 7_200_000;
const MAX_WAVE_SLOTS = 8;

// Shared capacity policy service: `lease: "request"` releases the RPC invocation slot after each
// call, NOT the logical grant itself. The coordinator explicitly calls `returnGrant` when the wave
// settles so the logical grant is never held across external approval, while retaining an `onExit`
// `lateReads` safety net for crashes mid-wave.
// Contract note: `returnGrant` MUST be idempotent and treat `grantId === ""` (when `ask` was denied
// or lost, or after `CapacityReturned` already cleared `grantId`) as a harmless `CapacityReturned`
// no-op, because `lateReads` evaluates at drain time rather than acting as an acquisition predicate.
const capacityService = cap.service("capacity-governor", {
  access: "shared",
  lease: "request",
  revision: "cap-v1",
  cmd: ["bun", "capacity-service.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  capacity: 4,
  queue: 32,
  actions: {
    ask: {
      input: { project: "string", requestedWorkers: "number" },
      outcomes: {
        CapacityGranted: { grantId: "string", workers: "number" },
        CapacityDenied: { reason: "string" },
        GovernorLost: { providerLost: "boolean", reason: "string" },
      },
      onProviderLost: "GovernorLost",
      retry: { maxAttempts: 3, backoffMs: 1_000, multiplier: 2, retryOutcomes: ["GovernorLost"] },
    },
    returnGrant: {
      input: { grantId: "string" },
      outcomes: {
        CapacityReturned: {},
        GovernorLost: { providerLost: "boolean", reason: "string" },
      },
      onProviderLost: "GovernorLost",
      retry: { maxAttempts: 3, backoffMs: 1_000, multiplier: 2, retryOutcomes: ["GovernorLost"] },
    },
  },
});

// Remote job bridge submitter (idempotent per requestId) and verifier.
const jobBridge = cap.program("job-bridge", {
  cmd: ["bun", "job-bridge.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  cleanupMs: 5_000,
  actions: {
    submitSummary: {
      input: { grantId: "string", batchChild: "string" },
      outcomes: {
        JobSubmitted: { workId: "string" },
        SubmitRefused: { reason: "string" },
      },
    },
    promoteCandidate: {
      input: { workId: "string", resultsDigest: "string", approver: "string" },
      outcomes: {
        CandidatePromoted: { releaseId: "string" },
        PromoteFailed: { reason: "string" },
      },
    },
  },
});

// Numbered event stream from the external job runner (split ended vs late results keys).
const jobFeed = cap.stream("job-feed", {
  source: "command",
  cmd: ["bun", "job-feed-stream.ts"],
  cwd: WORKSPACE,
  scope: "jobs",
  keyField: "deliveryKey",
  events: ["JobEnded", "JobResults"],
});

const jobsScope = scope.keyed("jobs", {
  keyField: "deliveryKey",
  policy: "reject-duplicate",
  events: ["JobEnded", "JobResults"],
});

const JobEnded = port<{
  deliveryKey: string;
  workId: string;
  resultsState: string;
  resultsDigest: string;
}>("JobEnded", {
  deliveryKey: "string",
  workId: "string",
  resultsState: "string",
  resultsDigest: "string",
});

const JobResults = port<{
  deliveryKey: string;
  workId: string;
  resultsDigest: string;
}>("JobResults", {
  deliveryKey: "string",
  workId: "string",
  resultsDigest: "string",
});

const PromoteApproved = port<{
  workId: string;
  resultsDigest: string;
  approver: string;
  isApproved: boolean;
}>("PromoteApproved", {
  workId: "string",
  resultsDigest: "string",
  approver: "string",
  isApproved: "boolean",
});

// Child trial program executed across batch slots via batchFrom.
const trialWorker = cap.program("trial-worker", {
  cmd: ["bun", "trial-worker.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  cleanupMs: 2_000,
  actions: {
    evaluateSlot: {
      input: { grantId: "string", slotSubject: "string" },
      outcomes: {
        SlotScored: { score: "number" },
        SlotFailed: { reason: "string" },
      },
    },
  },
});

const trialInitial = { grantId: "" };

const trialProgram = program({
  name: "capacity-trial-slot",
  caps: [trialWorker],
  limit: 2,
  timeoutMs: WORKER_TIMEOUT_MS,
  initial: trialInitial,
  rules: [
    on<unknown, typeof trialInitial>(
      { when: "program.started", reads: ["grantId"], requests: [trialWorker.actions.evaluateSlot] },
      (start, ctx) =>
        trialWorker.actions.evaluateSlot({ grantId: ctx.state.grantId, slotSubject: start.subject }),
    ),
    on({ when: trialWorker.ports.SlotScored, stops: ["success"] }, (ev) =>
      stop("success", { score: ev.score }),
    ),
    on({ when: trialWorker.ports.SlotFailed, stops: ["failure"] }, () => stop("failure")),
  ],
});

const WavePort = port<{ proposal: string; batch: string }>("trialWave", {
  proposal: "string",
  batch: "string",
});
const WaveReturned = port<{ child: string; success: number; loss: number }>("waveReturned", {
  child: "string",
  success: "number",
  loss: "number",
});
const WaveRefused = port<{ reason: string }>("waveRefused", { reason: "string" });

const waveExtensionPort = childPort("trialWave", trialProgram, { reserveMs: 5_000 });

// Ensures no run can settle in success after acquiring capacity without completing the wave and
// explicitly returning the logical grant before approval.
const capacityLifecycle = spec("sealed-capacity-lifecycle", {
  isSealed: true,
  observes: ["CapacityGranted", "waveReturned", "CapacityReturned"],
  state: {},
  initial: "idle",
  states: {
    idle: { kind: "cold", on: { CapacityGranted: "waving" } },
    waving: { kind: "hot", on: { waveReturned: "returning" } },
    returning: { kind: "hot", on: { CapacityReturned: "returned" } },
    returned: { kind: "cold" },
  },
});

// Binds submitted workId -> matching complete resultsDigest -> matching PromoteApproved -> promotion.
const promotionAudit = spec("sealed-promotion-audit", {
  isSealed: true,
  observes: ["JobSubmitted", "JobEnded", "JobResults", "PromoteApproved", "CandidatePromoted"],
  state: { auditedWorkId: "", auditedDigest: "" },
  initial: "idle",
  successStates: ["promoted"],
  states: {
    idle: {
      kind: "cold",
      on: {
        JobSubmitted: (ev) => ({
          to: "waitingResults",
          state: { auditedWorkId: ev.workId, auditedDigest: "" },
        }),
        PromoteApproved: (ev, state) =>
          ev.isApproved &&
          state.auditedWorkId !== "" &&
          ev.workId === state.auditedWorkId &&
          state.auditedDigest !== "" &&
          ev.resultsDigest === state.auditedDigest
            ? "releasing"
            : "violated",
      },
    },
    waitingResults: {
      kind: "cold",
      on: {
        JobEnded: (ev, state) =>
          ev.workId === state.auditedWorkId &&
          ev.resultsState === "complete" &&
          ev.resultsDigest !== ""
            ? { to: "awaitingApproval", state: { auditedDigest: ev.resultsDigest } }
            : "waitingResults",
        JobResults: (ev, state) =>
          ev.workId === state.auditedWorkId && ev.resultsDigest !== ""
            ? { to: "awaitingApproval", state: { auditedDigest: ev.resultsDigest } }
            : "waitingResults",
        PromoteApproved: "violated",
      },
    },
    awaitingApproval: {
      kind: "cold",
      on: {
        PromoteApproved: (ev, state) =>
          ev.isApproved &&
          ev.workId === state.auditedWorkId &&
          ev.resultsDigest === state.auditedDigest
            ? "releasing"
            : "violated",
      },
    },
    releasing: { kind: "hot", on: { CandidatePromoted: "promoted" } },
    promoted: { kind: "cold" },
    violated: { kind: "cold" },
  },
});

const coordinatorInitial = {
  targets: [] as string[],
  grantId: "",
  waveGrantId: "",
  waveChild: "",
  coordPhase: "starting",
  activeWorkId: "",
  resultsDigest: "",
  shouldOpenApproval: false,
};

export default program({
  name: "capacity-job-coordinator",
  input: { project: "string", requestedWorkers: "number", targets: { kind: "array", element: "string" } },
  caps: [capacityService, jobBridge, jobFeed],
  scopes: [jobsScope],
  specs: [capacityLifecycle, promotionAudit],
  limit: 16,
  timeoutMs: COORDINATOR_TIMEOUT_MS,
  extension: extensionBudget([{ port: waveExtensionPort, count: 1, maxBatchSlots: MAX_WAVE_SLOTS }]),
  effects: {
    trialWave: {
      input: WavePort.schema,
      outcomes: {
        waveReturned: WaveReturned.schema,
        waveRefused: WaveRefused.schema,
      },
    },
  },
  emits: {
    JobEnded: JobEnded.schema,
    JobResults: JobResults.schema,
  },
  initial: coordinatorInitial,
  rules: [
    reduce<
      { project: string; requestedWorkers: number; targets: readonly string[] },
      typeof coordinatorInitial
    >("program.started", (_, start) => ({
      targets: start.targets,
    })),
    on<
      { project: string; requestedWorkers: number; targets: readonly string[] },
      typeof coordinatorInitial
    >(
      {
        when: "program.started",
        reads: ["grantId"],
        requests: [capacityService.actions.ask, capacityService.actions.returnGrant],
        stops: ["failure"],
      },
      (start) =>
        start.targets.length === 0
          ? stop("failure")
          : capacityService.actions.ask(
              { project: start.project, requestedWorkers: start.requestedWorkers },
              {
                onExit: [
                  capacityService.actions.returnGrant({}, { lateReads: { grantId: "grantId" } }),
                ],
              },
            ),
    ),
    reduce<{ grantId: string; workers: number }, typeof coordinatorInitial>(
      capacityService.ports.CapacityGranted,
      (_, ev) => ({
        grantId: ev.grantId,
        waveGrantId: ev.grantId,
        coordPhase: "waving",
      }),
    ),
    on<{ grantId: string; workers: number }, typeof coordinatorInitial>(
      {
        when: capacityService.ports.CapacityGranted,
        reads: ["targets"],
        attaches: [WavePort],
      },
      (ev, ctx) =>
        attach(WavePort, {
          proposal: instantiate(trialProgram, { grantId: ev.grantId }),
          batch: batchFrom(ctx.state.targets, {
            capacity: ev.workers,
            idPrefix: "trial",
          }),
        }),
    ),
    reduce<{ child: string; success: number; loss: number }, typeof coordinatorInitial>(
      WaveReturned,
      (_, ev) => ({
        waveChild: ev.child,
        coordPhase: "returningGrant",
      }),
    ),
    // Explicitly release the logical capacity grant on wave settlement before submitting or
    // waiting for external approval.
    on<{ child: string; success: number; loss: number }, typeof coordinatorInitial>(
      {
        when: WaveReturned,
        reads: ["grantId"],
        requests: [capacityService.actions.returnGrant],
      },
      (_, ctx) => capacityService.actions.returnGrant({ grantId: ctx.state.grantId }),
    ),
    // Clear grantId so onExit's lateReads sends "" (harmless no-op) on clean exit.
    reduce<Record<string, never>, typeof coordinatorInitial>(
      capacityService.ports.CapacityReturned,
      () => ({
        grantId: "",
        coordPhase: "submitting",
      }),
    ),
    on<Record<string, never>, typeof coordinatorInitial>(
      {
        when: capacityService.ports.CapacityReturned,
        reads: ["waveGrantId", "waveChild"],
        requests: [jobBridge.actions.submitSummary],
      },
      (_, ctx) =>
        jobBridge.actions.submitSummary({
          grantId: ctx.state.waveGrantId,
          batchChild: ctx.state.waveChild,
        }),
    ),
    reduce<{ workId: string }, typeof coordinatorInitial>(jobBridge.ports.JobSubmitted, (_, ev) => ({
      activeWorkId: ev.workId,
      coordPhase: "waitingResults",
      resultsDigest: "",
      shouldOpenApproval: false,
    })),
    // Park in waitingResults; any feed events queued while submitSummary was in flight now drain
    // in order, and approval opens only on the single transition waitingResults -> awaitingApproval.
    on({ when: jobBridge.ports.JobSubmitted, stops: ["failure"] }, () =>
      delay("30m", stop("failure")),
    ),
    reduce<
      { deliveryKey: string; workId: string; resultsState: string; resultsDigest: string },
      typeof coordinatorInitial
    >(JobEnded, (state, ev) =>
      state.coordPhase === "waitingResults" &&
      ev.workId === state.activeWorkId &&
      ev.resultsState === "complete" &&
      ev.resultsDigest !== ""
        ? {
            coordPhase: "awaitingApproval",
            resultsDigest: ev.resultsDigest,
            shouldOpenApproval: true,
          }
        : {
            coordPhase: state.coordPhase,
            resultsDigest: state.resultsDigest,
            shouldOpenApproval: false,
          },
    ),
    reduce<
      { deliveryKey: string; workId: string; resultsDigest: string },
      typeof coordinatorInitial
    >(JobResults, (state, ev) =>
      state.coordPhase === "waitingResults" &&
      ev.workId === state.activeWorkId &&
      ev.resultsDigest !== ""
        ? {
            coordPhase: "awaitingApproval",
            resultsDigest: ev.resultsDigest,
            shouldOpenApproval: true,
          }
        : {
            coordPhase: state.coordPhase,
            resultsDigest: state.resultsDigest,
            shouldOpenApproval: false,
          },
    ),
    on<unknown, typeof coordinatorInitial>(
      {
        when: JobEnded,
        reads: ["shouldOpenApproval", "coordPhase"],
        wakes: [PromoteApproved],
        stops: ["failure"],
      },
      (_, ctx) =>
        ctx.state.shouldOpenApproval
          ? awakeable(PromoteApproved, {
              deadlineMs: 3_600_000,
              onExpire: stop("failure"),
            })
          : ctx.state.coordPhase === "awaitingApproval"
            ? delay("1h", stop("failure"))
            : delay("30m", stop("failure")),
    ),
    on<unknown, typeof coordinatorInitial>(
      {
        when: JobResults,
        reads: ["shouldOpenApproval", "coordPhase"],
        wakes: [PromoteApproved],
        stops: ["failure"],
      },
      (_, ctx) =>
        ctx.state.shouldOpenApproval
          ? awakeable(PromoteApproved, {
              deadlineMs: 3_600_000,
              onExpire: stop("failure"),
            })
          : ctx.state.coordPhase === "awaitingApproval"
            ? delay("1h", stop("failure"))
            : delay("30m", stop("failure")),
    ),
    on<
      { workId: string; resultsDigest: string; approver: string; isApproved: boolean },
      typeof coordinatorInitial
    >(
      {
        when: PromoteApproved,
        reads: ["coordPhase", "activeWorkId", "resultsDigest"],
        requests: [jobBridge.actions.promoteCandidate],
        stops: ["failure"],
      },
      (ev, ctx) =>
        ev.isApproved &&
        ctx.state.coordPhase === "awaitingApproval" &&
        ev.workId === ctx.state.activeWorkId &&
        ev.resultsDigest === ctx.state.resultsDigest
          ? jobBridge.actions.promoteCandidate({
              workId: ev.workId,
              resultsDigest: ev.resultsDigest,
              approver: ev.approver,
            })
          : stop("failure"),
    ),
    on({ when: jobBridge.ports.CandidatePromoted, stops: ["success"] }, (ev) =>
      stop("success", { releaseId: ev.releaseId }),
    ),
    on({ when: capacityService.ports.CapacityDenied, stops: ["failure"] }, () => stop("failure")),
    on({ when: capacityService.ports.GovernorLost, stops: ["failure"] }, () => stop("failure")),
    on({ when: WaveRefused, stops: ["failure"] }, () => stop("failure")),
    on({ when: jobBridge.ports.SubmitRefused, stops: ["failure"] }, () => stop("failure")),
    on({ when: jobBridge.ports.PromoteFailed, stops: ["failure"] }, () => stop("failure")),
  ],
});
