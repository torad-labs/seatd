/**
 * Reference fractal multi-stage RSI lab combining `@seatd/program` and `@seatd/gym`:
 * - Trusted exam boundary: ONLY `examiner` may read `SEALED_EXAM`. Every owned non-examiner
 *   capability (`fastGate`, `reviewer`, `architect`, `drill-runner`) and every child port
 *   (`drillBranch`, `openBranch`, `loops`) enforces `deniedPaths: [SEALED_EXAM]` at the OS sandbox
 *   layer. `trainer` is a shared `cap.service` (shared services cannot declare per-run sandboxes),
 *   so its exam isolation is enforced at the host service boundary (separate service account/mount
 *   namespace without access to `SEALED_EXAM`, reading only admitted `sourceRef` artifacts).
 * - Fast deterministic gate contracts to zero spawned agents on clean eras (`GateClean` -> direct
 *   trainer update -> independent sealed `examiner.certify`).
 * - Stalled eras invoke fail-open confined `trainingReview`, then open a bounded `choose` policy
 *   menu (`drillBatch` | `synthesizeOpenChild` | `trainDirectly`). `drillBatch` fans out individual
 *   `seeds` from `GateStalled` while keeping `stalledGap` in `instantiate(drillChildProgram, ...)`.
 * - Single foreground era-advance owner: only `ExamPromoted` / `ExamDropped` advance `era` and
 *   enter the inter-era cadence window (`betweenEras`). `LoopSettled` from background `cap.subprogram`
 *   loops only records evidence when `ev.childRunId === state.activeLoopId`, ignores stale prior
 *   loops, and never launches competing updates, mixes `candidateCheckRef`, or bypasses `maxEras`.
 * - `sealed-rsi-constitution` (`isSealed: true`) tracks `pendingCheckpoint` across `CheckpointReady`
 *   -> `ExamPromoted` / `ExamDropped` / `ExamGraduated`, entering a permanent `violated` state on
 *   any mismatched checkpoint identity.
 *
 * Verify with: `seatd check examples/programs/multi-stage-rsi-lab.ts`
 */
import { trainingReview } from "@seatd/gym";
import {
  attach,
  batchFrom,
  cap,
  childPort,
  choose,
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
  tsProposal,
} from "@seatd/program";

const WORKSPACE = "/workspace/rsi-lab";
const EVIDENCE_DIR = "/workspace/rsi-lab/evidence";
const SEALED_EXAM = "/datasets/confirm-held-out";
const DRILL_TIMEOUT_MS = 300_000;
const LAB_TIMEOUT_MS = 7 * 86_400_000;

const fastGate = cap.program("fastGate", {
  cmd: ["bun", "fast-gate.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  sandbox: { network: "none", deniedPaths: [SEALED_EXAM] },
  actions: {
    check: {
      input: { era: "number", checkpoint: "string", playbookRef: "string" },
      outcomes: {
        GateClean: { triesPath: "string", score: "number" },
        GateStalled: {
          gap: "string",
          triesPath: "string",
          logsPath: "string",
          seeds: { kind: "array", element: "string" },
        },
        GateTransientErr: { reason: "string" },
      },
      retry: { maxAttempts: 3, backoffMs: 2_000, multiplier: 2, retryOutcomes: ["GateTransientErr"] },
    },
  },
});

const reviewer = trainingReview("reviewer", {
  cwd: WORKSPACE,
  readOnlyFrom: [EVIDENCE_DIR],
  sealedPaths: [SEALED_EXAM],
  verdictOptions: ["capability-gap", "broken-env", "noise"],
  extraInstructions: "Identify the highest-leverage stalled skill and propose one falsifiable drill.",
});

const architect = cap.program("architect", {
  cmd: ["bun", "architect.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  sandbox: { network: "inherit", deniedPaths: [SEALED_EXAM] },
  actions: {
    synthesize: {
      input: { era: "number", gap: "string", proposedChange: "string", playbookRef: "string" },
      outcomes: {
        TopologyProposed: {
          tsProgramPath: "string",
          loopPlanJson: "string",
          loopId: "string",
          candidateCheckRef: "string",
        },
        SynthesisFailed: { reason: "string" },
      },
    },
  },
});

// Shared GPU trainer service: Seatd intentionally disallows per-run `sandbox` on shared services.
// Isolation from `SEALED_EXAM` is enforced at the host service boundary (dedicated non-examiner
// service user/mount namespace; inputs restricted to admitted `sourceRef` paths).
const trainerService = cap.service("trainer", {
  access: "shared",
  lease: "request",
  revision: "trainer-v2",
  cmd: ["python3", "-m", "lab.trainer_service"],
  cwd: WORKSPACE,
  io: "jsonl",
  capacity: 1,
  queue: 16,
  actions: {
    update: {
      input: { parentCheckpoint: "string", sourceRef: "string" },
      outcomes: {
        CheckpointReady: { candidateCheckpoint: "string", parentCheckpoint: "string" },
        TrainerLost: { providerLost: "boolean", reason: "string" },
        UpdateRejected: { reason: "string" },
      },
      onProviderLost: "TrainerLost",
      retry: { maxAttempts: 3, backoffMs: 2_000, multiplier: 2, retryOutcomes: ["TrainerLost"] },
    },
  },
});

// Sole trusted capability permitted to read `SEALED_EXAM`.
const examiner = cap.program("examiner", {
  cmd: ["bun", "sealed-examiner.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  actions: {
    certify: {
      input: { candidateCheckpoint: "string", parentCheckpoint: "string", candidateCheckRef: "string" },
      outcomes: {
        ExamPromoted: { checkpoint: "string", playbookRef: "string", score: "number" },
        ExamDropped: { candidateCheckpoint: "string", parentCheckpoint: "string", score: "number" },
        ExamGraduated: { checkpoint: "string", score: "number" },
      },
    },
  },
});

const drillTool = cap.program("drill-runner", {
  cmd: ["bun", "drill-runner.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  sandbox: { network: "none", deniedPaths: [SEALED_EXAM] },
  cleanupMs: 2_000,
  actions: {
    runDrill: {
      input: { gap: "string", seed: "string" },
      outcomes: {
        DrillSolved: { reward: "number" },
        DrillMissed: { reason: "string" },
      },
    },
  },
});

const drillInitial = { gap: "" };

const drillChildProgram = program({
  name: "rsi-drill-child",
  caps: [drillTool],
  limit: 4,
  timeoutMs: DRILL_TIMEOUT_MS,
  initial: drillInitial,
  rules: [
    on<unknown, typeof drillInitial>(
      { when: "program.started", reads: ["gap"], requests: [drillTool.actions.runDrill] },
      (start, ctx) => drillTool.actions.runDrill({ gap: ctx.state.gap, seed: start.subject }),
    ),
    on({ when: drillTool.ports.DrillSolved, stops: ["success"] }, (ev) =>
      stop("success", { reward: ev.reward }),
    ),
    on({ when: drillTool.ports.DrillMissed, stops: ["failure"] }, () => stop("failure")),
  ],
});

const loops = cap.subprogram("loops", { cwd: WORKSPACE, actions: ["spawnLoop"] });

const loopsScope = scope.keyed("loops", {
  keyField: "wakeKey",
  policy: "reject-duplicate",
  events: ["loopSettled"],
});

const LOOP_SETTLED_SHAPE = {
  childRunId: "string",
  disposition: "string",
  batchStatus: "string",
  success: "number",
  loss: "number",
  valuesJson: "string",
  wakeKey: "string",
} as const;

const LoopSettled = port<{
  childRunId: string;
  disposition: string;
  batchStatus: string;
  success: number;
  loss: number;
  valuesJson: string;
  wakeKey: string;
}>("loopSettled", LOOP_SETTLED_SHAPE);

const DrillBranch = port<{ proposal: string; batch: string }>("drillBranch", {
  proposal: "string",
  batch: "string",
});
const DrillReturned = port<{ child: string; success: number; loss: number }>("drillReturned", {
  child: "string",
  success: "number",
  loss: "number",
});
const DrillRefused = port<{ reason: string }>("drillRefused", { reason: "string" });

const OpenBranch = port<{ proposal: string }>("openBranch", { proposal: "string" });
const OpenReturned = port<{ child: string }>("openReturned", { child: "string" });
const OpenRefused = port<{ reason: string }>("openRefused", { reason: "string" });

const drillPort = childPort("drillBranch", drillChildProgram, {
  reserveMs: 5_000,
  deniedPaths: [SEALED_EXAM],
});
const openPort = childPort("openBranch", drillChildProgram, {
  reserveMs: 5_000,
  deniedPaths: [SEALED_EXAM],
  isOpenTopology: true,
});
const loopsPort = childPort("loops", drillChildProgram, {
  reserveMs: 5_000,
  deniedPaths: [SEALED_EXAM],
  isOpenTopology: true,
});

// Tracks exact pendingCheckpoint identity across trainer -> examiner so a stale or mismatched
// exam verdict permanently enters `violated` and cannot certify graduation.
const constitution = spec("sealed-rsi-constitution", {
  isSealed: true,
  observes: ["CheckpointReady", "ExamPromoted", "ExamDropped", "ExamGraduated"],
  state: { auditedCheckpoint: "" },
  initial: "idle",
  successStates: ["graduated"],
  states: {
    idle: {
      kind: "cold",
      on: {
        CheckpointReady: (ev) => ({
          to: "examining",
          state: { auditedCheckpoint: ev.candidateCheckpoint },
        }),
      },
    },
    examining: {
      kind: "hot",
      on: {
        ExamPromoted: (ev, state) =>
          ev.checkpoint === state.auditedCheckpoint
            ? { to: "idle", state: { auditedCheckpoint: "" } }
            : "violated",
        ExamDropped: (ev, state) =>
          ev.candidateCheckpoint === state.auditedCheckpoint
            ? { to: "idle", state: { auditedCheckpoint: "" } }
            : "violated",
        ExamGraduated: (ev, state) =>
          ev.checkpoint === state.auditedCheckpoint
            ? { to: "graduated", state: { auditedCheckpoint: "" } }
            : "violated",
      },
    },
    graduated: { kind: "cold" },
    violated: { kind: "cold" },
  },
});

const reviewFlow = reviewer.rules({
  when: "GateStalled",
  reads: { triesPath: "lastTriesPath", logsPath: "lastLogsPath" },
  defaults: { historyPath: `${EVIDENCE_DIR}/predictions.jsonl` },
});

const labInitial = {
  era: 1,
  maxEras: 16,
  labPhase: "checking",
  checkpoint: "ckpt-seed",
  pendingCheckpoint: "",
  checkpointMatched: false,
  playbookRef: "playbook-v0",
  candidateCheckRef: "",
  stalledGap: "",
  lastTriesPath: "",
  lastLogsPath: "",
  lastSeeds: [] as string[],
  nextTsProgramPath: "",
  activeLoopId: "",
  lastLoopDisposition: "",
  lastLoopValuesJson: "",
  ...reviewFlow.initial,
};

export default program({
  name: "multi-stage-rsi-lab",
  caps: [fastGate, reviewer.capability, architect, trainerService, examiner, loops],
  scopes: [loopsScope],
  specs: [constitution],
  limit: 128,
  timeoutMs: LAB_TIMEOUT_MS,
  extension: extensionBudget(
    [
      { port: drillPort, count: 4, maxBatchSlots: 4 },
      { port: openPort, count: 4 },
      { port: loopsPort, count: 2 },
    ],
    { maxDepth: 2 },
  ),
  effects: {
    drillBranch: {
      input: DrillBranch.schema,
      outcomes: { drillReturned: DrillReturned.schema, drillRefused: DrillRefused.schema },
    },
    openBranch: {
      input: OpenBranch.schema,
      outcomes: { openReturned: OpenReturned.schema, openRefused: OpenRefused.schema },
    },
  },
  emits: { loopSettled: LOOP_SETTLED_SHAPE },
  initial: labInitial,
  rules: [
    on<unknown, typeof labInitial>(
      { when: "program.started", reads: ["era", "checkpoint", "playbookRef"], requests: [fastGate.actions.check] },
      (_, ctx) =>
        fastGate.actions.check({
          era: ctx.state.era,
          checkpoint: ctx.state.checkpoint,
          playbookRef: ctx.state.playbookRef,
        }),
    ),
    reduce<{ triesPath: string; score: number }, typeof labInitial>(fastGate.ports.GateClean, (_, ev) => ({
      labPhase: "training",
      stalledGap: "",
      lastTriesPath: ev.triesPath,
    })),
    reduce<
      { gap: string; triesPath: string; logsPath: string; seeds: readonly string[] },
      typeof labInitial
    >(fastGate.ports.GateStalled, (_, ev) => ({
      labPhase: "reviewing",
      stalledGap: ev.gap,
      lastTriesPath: ev.triesPath,
      lastLogsPath: ev.logsPath,
      lastSeeds: ev.seeds,
    })),

    // Fast contraction path on clean eras: zero agents or child trees spawned.
    on<{ triesPath: string; score: number }, typeof labInitial>(
      { when: fastGate.ports.GateClean, reads: ["checkpoint"], requests: [trainerService.actions.update] },
      (ev, ctx) =>
        trainerService.actions.update({ parentCheckpoint: ctx.state.checkpoint, sourceRef: ev.triesPath }),
    ),

    // Confined read-only diagnosis on stalled eras.
    ...reviewFlow.reducers,
    ...reviewFlow.rules,

    // Bounded replaceable policy menu: deterministic default, human/model steerable via `choose`.
    on<
      { verdict: string; proposedChange: string; isNoChange: boolean },
      typeof labInitial
    >(
      {
        id: "choose-expansion-strategy",
        when: reviewFlow.settledPort,
        reads: ["era", "stalledGap", "playbookRef", "checkpoint", "lastTriesPath", "lastSeeds"],
        chooses: ["expansionStrategy"],
        requests: [architect.actions.synthesize, trainerService.actions.update],
        attaches: [DrillBranch],
      },
      (rev, ctx) =>
        choose("expansionStrategy", {
          context: ["era", "stalledGap"],
          defaultOption: "drillBatch",
          options: {
            drillBatch: attach(DrillBranch, {
              proposal: instantiate(drillChildProgram, { gap: ctx.state.stalledGap }),
              batch: batchFrom(ctx.state.lastSeeds, {
                capacity: 2,
                idPrefix: "drill",
              }),
            }),
            synthesizeOpenChild: architect.actions.synthesize({
              era: ctx.state.era,
              gap: ctx.state.stalledGap,
              proposedChange: rev.proposedChange,
              playbookRef: ctx.state.playbookRef,
            }),
            trainDirectly: trainerService.actions.update({
              parentCheckpoint: ctx.state.checkpoint,
              sourceRef: ctx.state.lastTriesPath,
            }),
          },
        }),
    ),

    reduce<
      { tsProgramPath: string; loopPlanJson: string; loopId: string; candidateCheckRef: string },
      typeof labInitial
    >(architect.ports.TopologyProposed, (_, ev) => ({
      labPhase: "expanding",
      nextTsProgramPath: ev.tsProgramPath,
      activeLoopId: ev.loopId,
      candidateCheckRef: ev.candidateCheckRef,
    })),

    on<
      { tsProgramPath: string; loopPlanJson: string; loopId: string; candidateCheckRef: string },
      typeof labInitial
    >(
      { when: architect.ports.TopologyProposed, requests: [loops.actions.spawnLoop] },
      (ev) =>
        loops.actions.spawnLoop({
          childRunId: ev.loopId,
          subject: "background-drill",
          proposal: ev.loopPlanJson,
          batch: "",
          wakeScope: "loops",
          wakeKey: ev.loopId,
          wakeEvent: "loopSettled",
        }),
    ),

    reduce<unknown, typeof labInitial>(loops.ports.loopSpawnFailed, () => ({
      activeLoopId: "",
    })),

    on<unknown, typeof labInitial>(
      { when: loops.ports.loopSpawned, reads: ["nextTsProgramPath", "stalledGap"], attaches: [OpenBranch] },
      (_, ctx) =>
        attach(OpenBranch, {
          proposal: tsProposal(ctx.state.nextTsProgramPath, { initial: { gap: ctx.state.stalledGap } }),
        }),
    ),

    on<unknown, typeof labInitial>(
      { when: loops.ports.loopSpawnFailed, reads: ["nextTsProgramPath", "stalledGap"], attaches: [OpenBranch] },
      (_, ctx) =>
        attach(OpenBranch, {
          proposal: tsProposal(ctx.state.nextTsProgramPath, { initial: { gap: ctx.state.stalledGap } }),
        }),
    ),

    on<{ child: string; success: number; loss: number }, typeof labInitial>(
      { when: DrillReturned, reads: ["checkpoint"], requests: [trainerService.actions.update] },
      (done, ctx) =>
        trainerService.actions.update({ parentCheckpoint: ctx.state.checkpoint, sourceRef: done.child }),
    ),
    on<{ child: string }, typeof labInitial>(
      { when: OpenReturned, reads: ["checkpoint"], requests: [trainerService.actions.update] },
      (done, ctx) =>
        trainerService.actions.update({ parentCheckpoint: ctx.state.checkpoint, sourceRef: done.child }),
    ),
    on<unknown, typeof labInitial>(
      { when: DrillRefused, reads: ["checkpoint", "lastTriesPath"], requests: [trainerService.actions.update] },
      (_, ctx) =>
        trainerService.actions.update({
          parentCheckpoint: ctx.state.checkpoint,
          sourceRef: ctx.state.lastTriesPath,
        }),
    ),
    on<unknown, typeof labInitial>(
      { when: OpenRefused, reads: ["checkpoint", "lastTriesPath"], requests: [trainerService.actions.update] },
      (_, ctx) =>
        trainerService.actions.update({
          parentCheckpoint: ctx.state.checkpoint,
          sourceRef: ctx.state.lastTriesPath,
        }),
    ),
    on<unknown, typeof labInitial>(
      { when: architect.ports.SynthesisFailed, reads: ["checkpoint", "lastTriesPath"], requests: [trainerService.actions.update] },
      (_, ctx) =>
        trainerService.actions.update({
          parentCheckpoint: ctx.state.checkpoint,
          sourceRef: ctx.state.lastTriesPath,
        }),
    ),

    reduce<{ candidateCheckpoint: string; parentCheckpoint: string }, typeof labInitial>(
      trainerService.ports.CheckpointReady,
      (_, ev) => ({
        labPhase: "examining",
        pendingCheckpoint: ev.candidateCheckpoint,
        checkpointMatched: false,
      }),
    ),

    // Independent sealed exam certifies every candidate checkpoint.
    on<{ candidateCheckpoint: string; parentCheckpoint: string }, typeof labInitial>(
      {
        when: trainerService.ports.CheckpointReady,
        reads: ["candidateCheckRef"],
        requests: [examiner.actions.certify],
      },
      (ready, ctx) =>
        examiner.actions.certify({
          candidateCheckpoint: ready.candidateCheckpoint,
          parentCheckpoint: ready.parentCheckpoint,
          candidateCheckRef: ctx.state.candidateCheckRef,
        }),
    ),

    // Single foreground era-advance owner: ExamPromoted / ExamDropped verify pendingCheckpoint,
    // advance `era`, clear `candidateCheckRef`, and enter the `betweenEras` window.
    reduce<{ checkpoint: string; playbookRef: string; score: number }, typeof labInitial>(
      examiner.ports.ExamPromoted,
      (state, ev) =>
        ev.checkpoint === state.pendingCheckpoint
          ? {
              checkpoint: ev.checkpoint,
              playbookRef: ev.playbookRef,
              candidateCheckRef: "",
              pendingCheckpoint: "",
              checkpointMatched: true,
              labPhase: "betweenEras",
              era: state.era + 1,
            }
          : {
              checkpoint: state.checkpoint,
              playbookRef: state.playbookRef,
              candidateCheckRef: state.candidateCheckRef,
              pendingCheckpoint: state.pendingCheckpoint,
              checkpointMatched: false,
              labPhase: "failed",
              era: state.era,
            },
    ),
    reduce<{ candidateCheckpoint: string; parentCheckpoint: string; score: number }, typeof labInitial>(
      examiner.ports.ExamDropped,
      (state, ev) =>
        ev.candidateCheckpoint === state.pendingCheckpoint
          ? {
              checkpoint: ev.parentCheckpoint,
              candidateCheckRef: "",
              pendingCheckpoint: "",
              checkpointMatched: true,
              labPhase: "betweenEras",
              era: state.era + 1,
            }
          : {
              checkpoint: state.checkpoint,
              candidateCheckRef: state.candidateCheckRef,
              pendingCheckpoint: state.pendingCheckpoint,
              checkpointMatched: false,
              labPhase: "failed",
              era: state.era,
            },
    ),
    reduce<{ checkpoint: string; score: number }, typeof labInitial>(
      examiner.ports.ExamGraduated,
      (state, ev) => ({
        checkpointMatched: ev.checkpoint === state.pendingCheckpoint,
        pendingCheckpoint: "",
      }),
    ),

    on<unknown, typeof labInitial>(
      {
        when: examiner.ports.ExamPromoted,
        reads: ["checkpointMatched", "era", "maxEras", "checkpoint", "playbookRef"],
        requests: [fastGate.actions.check],
        stops: ["exhausted", "failure"],
      },
      (_, ctx) =>
        !ctx.state.checkpointMatched
          ? stop("failure")
          : ctx.state.era <= ctx.state.maxEras
            ? delay(
                "1s",
                fastGate.actions.check({
                  era: ctx.state.era,
                  checkpoint: ctx.state.checkpoint,
                  playbookRef: ctx.state.playbookRef,
                }),
              )
            : stop("exhausted"),
    ),
    on<unknown, typeof labInitial>(
      {
        when: examiner.ports.ExamDropped,
        reads: ["checkpointMatched", "era", "maxEras", "checkpoint", "playbookRef"],
        requests: [fastGate.actions.check],
        stops: ["exhausted", "failure"],
      },
      (_, ctx) =>
        !ctx.state.checkpointMatched
          ? stop("failure")
          : ctx.state.era <= ctx.state.maxEras
            ? delay(
                "1s",
                fastGate.actions.check({
                  era: ctx.state.era,
                  checkpoint: ctx.state.checkpoint,
                  playbookRef: ctx.state.playbookRef,
                }),
              )
            : stop("exhausted"),
    ),

    // Background loop wakes only record evidence when childRunId matches activeLoopId; stale wakes
    // leave state untouched. Re-arms the inter-era cadence delay without launching competing work,
    // advancing era, mutating candidateCheckRef, or bypassing maxEras.
    reduce<
      {
        childRunId: string;
        disposition: string;
        batchStatus: string;
        success: number;
        loss: number;
        valuesJson: string;
        wakeKey: string;
      },
      typeof labInitial
    >(LoopSettled, (state, ev) =>
      state.activeLoopId !== "" && ev.childRunId === state.activeLoopId
        ? {
            activeLoopId: "",
            lastLoopDisposition: ev.disposition,
            lastLoopValuesJson: ev.valuesJson,
          }
        : {
            activeLoopId: state.activeLoopId,
            lastLoopDisposition: state.lastLoopDisposition,
            lastLoopValuesJson: state.lastLoopValuesJson,
          },
    ),
    on<unknown, typeof labInitial>(
      {
        when: LoopSettled,
        reads: ["labPhase", "era", "maxEras", "checkpoint", "playbookRef"],
        requests: [fastGate.actions.check],
        stops: ["exhausted", "failure"],
      },
      (_, ctx) =>
        ctx.state.era > ctx.state.maxEras
          ? stop("exhausted")
          : ctx.state.labPhase === "betweenEras"
            ? delay(
                "1s",
                fastGate.actions.check({
                  era: ctx.state.era,
                  checkpoint: ctx.state.checkpoint,
                  playbookRef: ctx.state.playbookRef,
                }),
              )
            : delay("1h", stop("failure")),
    ),

    on<{ checkpoint: string; score: number }, typeof labInitial>(
      { when: examiner.ports.ExamGraduated, reads: ["checkpointMatched"], stops: ["graduated", "failure"] },
      (ev, ctx) =>
        ctx.state.checkpointMatched
          ? stop("graduated", { checkpoint: ev.checkpoint, score: ev.score })
          : stop("failure"),
    ),
    on({ when: fastGate.ports.GateTransientErr, stops: ["failure"] }, () => stop("failure")),
    on({ when: trainerService.ports.TrainerLost, stops: ["failure"] }, () => stop("failure")),
    on({ when: trainerService.ports.UpdateRejected, stops: ["failure"] }, () => stop("failure")),
  ],
});
