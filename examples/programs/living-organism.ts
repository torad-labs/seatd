/**
 * Living Seatd organism whose computational topology co-evolves over days:
 * - Fast deterministic local gate (`fastGate.check`) runs first at zero LLM cost when clean.
 * - On stall (`gateStalled`), `architect.synthesize` proposes both a background loop
 *   (`loops.spawnLoop`) and an open-topology child program (`isOpenTopology: true` on `evolveBranch`).
 * - A sealed examiner (`examiner.certify`) gates promotion; once clean (`gateClean`),
 *   `loops.cancelLoop` prunes superseded background loops so the organism contracts cleanly.
 * - See `examples/programs/gym-organism.ts` for the high-level `@seatd/gym` `organism(...)` builder
 *   that compiles this entire pattern (including `trainingReview`, `sealedPaths`, and `.ts` proposals)
 *   from a concise declaration.
 */
import { attach, cap, on, port, program, reduce, scope, spec, stop, tsProposal } from "@seatd/program";

const ORGANISM_TIMEOUT_MS = 86_400_000;
const ORGANISM_CWD = "/workspace/organism";

const fastGate = cap.program("fastGate", {
  cmd: ["bun", "fast-gate.ts"],
  cwd: ORGANISM_CWD,
  io: "jsonl",
  actions: {
    check: {
      input: { era: "number" },
      outcomes: {
        gateClean: { score: "number" },
        gateStalled: { gap: "string" },
      },
    },
  },
});

const architect = cap.program("architect", {
  cmd: ["bun", "topology-architect.ts"],
  cwd: ORGANISM_CWD,
  io: "jsonl",
  actions: {
    synthesize: {
      input: { gap: "string" },
      outcomes: {
        topologyProposed: {
          childPlanJson: "string",
          loopPlanJson: "string",
          loopId: "string",
        },
      },
    },
  },
});

const examiner = cap.program("examiner", {
  cmd: ["bun", "sealed-examiner.ts"],
  cwd: ORGANISM_CWD,
  io: "jsonl",
  actions: {
    certify: {
      input: { child: "string" },
      outcomes: {
        certified: { isPromoted: "boolean" },
      },
    },
  },
});

const loops = cap.subprogram("loops", { cwd: ORGANISM_CWD });

const sealedPromotion = spec("sealed-promotion", {
  isSealed: true,
  observes: ["gateClean", "certified"],
  state: {},
  initial: "watching",
  states: {
    watching: {
      kind: "cold",
      on: { gateClean: "watching", certified: "watching" },
    },
  },
});

const loopScope = scope.keyed("loops", {
  keyField: "wakeKey",
  policy: "reject-duplicate",
  events: ["loopSettled"],
});

const gateStalledPort = port<{ gap: string }>("gateStalled", { gap: "string" });
const topologyProposedPort = port<{
  childPlanJson: string;
  loopPlanJson: string;
  loopId: string;
}>("topologyProposed", {
  childPlanJson: "string",
  loopPlanJson: "string",
  loopId: "string",
});
const branchDonePort = port<{ child: string }>("branchDone", { child: "string" });
const certifiedPort = port<{ isPromoted: boolean }>("certified", { isPromoted: "boolean" });
const loopCancelledPort = port<{ childRunId: string }>("loopCancelled", { childRunId: "string" });
const LOOP_SETTLED_SHAPE = {
  childRunId: "string",
  disposition: "string",
  batchStatus: "string",
  success: "number",
  loss: "number",
  valuesJson: "string",
  wakeKey: "string",
} as const;

const loopSettledPort = port<{
  childRunId: string;
  disposition: string;
  batchStatus: string;
  success: number;
  loss: number;
  valuesJson: string;
  wakeKey: string;
}>("loopSettled", LOOP_SETTLED_SHAPE);

const initial = {
  era: 1,
  lastGap: "",
  nextChildPlan: "",
  nextLoopPlan: "",
  activeLoopId: "",
  lastChild: "",
  isPromoted: false,
};

export default program({
  name: "living-organism",
  caps: [fastGate, architect, examiner, loops],
  scopes: [loopScope],
  specs: [sealedPromotion],
  effects: {
    evolveBranch: {
      input: { proposal: "string" },
      outcomes: {
        branchDone: { child: "string" },
        branchRefused: { reason: "string" },
      },
    },
  },
  emits: { loopSettled: LOOP_SETTLED_SHAPE },
  limit: 32,
  timeoutMs: ORGANISM_TIMEOUT_MS,
  initial,
  reducers: [
    reduce<{ gap: string }, typeof initial>(gateStalledPort, (_, event) => ({ lastGap: event.gap })),
    reduce<{ childPlanJson: string; loopPlanJson: string; loopId: string }, typeof initial>(
      topologyProposedPort,
      (_, event) => ({
        nextChildPlan: event.childPlanJson,
        nextLoopPlan: event.loopPlanJson,
        activeLoopId: event.loopId,
      }),
    ),
    reduce<{ child: string }, typeof initial>(branchDonePort, (_, event) => ({ lastChild: event.child })),
    reduce<{ isPromoted: boolean }, typeof initial>(certifiedPort, (state, event) => ({
      isPromoted: event.isPromoted,
      era: state.era + 1,
    })),
    reduce<{ childRunId: string }, typeof initial>(loopCancelledPort, () => ({ activeLoopId: "" })),
  ],
  rules: [
    on<unknown, typeof initial>(
      { id: "check-fast-gate", when: "program.started", reads: ["era"], requests: [fastGate.actions.check] },
      (_, ctx) => fastGate.actions.check({ era: ctx.state.era }),
    ),
    on<unknown, typeof initial>(
      {
        id: "on-gate-clean",
        when: "gateClean",
        reads: ["activeLoopId"],
        requests: [loops.actions.cancelLoop],
        stops: ["success"],
      },
      (_, ctx) => {
        if (ctx.state.activeLoopId !== "") {
          return loops.actions.cancelLoop({ childRunId: ctx.state.activeLoopId });
        }
        return stop("success");
      },
    ),
    on({ id: "on-loop-pruned", when: "loopCancelled", stops: ["success"] }, () => stop("success")),
    on({ id: "on-loop-cancel-failed", when: "loopCancelFailed", stops: ["failure"] }, () => stop("failure")),
    on<unknown, typeof initial>(
      {
        id: "synthesize-topology",
        when: "gateStalled",
        reads: ["lastGap"],
        requests: [architect.actions.synthesize],
      },
      (_, ctx) => architect.actions.synthesize({ gap: ctx.state.lastGap }),
    ),
    on<unknown, typeof initial>(
      {
        id: "spawn-drill-loop",
        when: "topologyProposed",
        reads: ["activeLoopId", "nextLoopPlan"],
        requests: [loops.actions.spawnLoop],
      },
      (_, ctx) =>
        loops.actions.spawnLoop({
          childRunId: ctx.state.activeLoopId,
          subject: "drill",
          proposal: ctx.state.nextLoopPlan,
          batch: "",
          wakeScope: "loops",
          wakeKey: ctx.state.activeLoopId,
          wakeEvent: "loopSettled",
        }),
    ),
    on<unknown, typeof initial>(
      { id: "attach-open-child", when: "loopSpawned", reads: ["era", "nextChildPlan"], attaches: ["evolveBranch"] },
      (_, ctx) =>
        attach("evolveBranch", {
          proposal:
            ctx.state.nextChildPlan.includes(".ts")
              ? tsProposal(ctx.state.nextChildPlan, { initial: { era: ctx.state.era } })
              : ctx.state.nextChildPlan,
        }),
    ),
    on<unknown, typeof initial>(
      {
        id: "fallback-on-loop-fail",
        when: "loopSpawnFailed",
        reads: ["nextChildPlan"],
        attaches: ["evolveBranch"],
      },
      (_, ctx) => attach("evolveBranch", { proposal: ctx.state.nextChildPlan }),
    ),
    on<unknown, typeof initial>(
      {
        id: "certify-branch",
        when: "branchDone",
        reads: ["lastChild"],
        requests: [examiner.actions.certify],
      },
      (_, ctx) => examiner.actions.certify({ child: ctx.state.lastChild }),
    ),
    on<unknown, typeof initial>(
      { id: "recover-refusal", when: "branchRefused", reads: ["era"], requests: [fastGate.actions.check] },
      (_, ctx) => fastGate.actions.check({ era: ctx.state.era }),
    ),
    on<unknown, typeof initial>(
      { id: "on-loop-settled", when: loopSettledPort, reads: ["era"], requests: [fastGate.actions.check] },
      (_, ctx) => fastGate.actions.check({ era: ctx.state.era }),
    ),
    on<unknown, typeof initial>(
      {
        id: "advance-era",
        when: "certified",
        reads: ["isPromoted", "era"],
        requests: [fastGate.actions.check],
        stops: ["failure"],
      },
      (_, ctx) => {
        if (ctx.state.isPromoted) {
          return fastGate.actions.check({ era: ctx.state.era });
        }
        return stop("failure");
      },
    ),
  ],
});
