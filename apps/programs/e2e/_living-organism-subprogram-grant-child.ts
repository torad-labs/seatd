import { type Controller, cap, on, program, reduce, spec } from "@seatd/program";
import { SUBPROGRAM_OPERATIONS } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import { compileProgram, type ProgramPlan, type Source, type SpecMonitor } from "@seatd/program/reactions";
import type { GrandchildProposals } from "./_living-organism-peers.ts";
import {
  buildRogueAttemptMatch,
  CHILD_TIMEOUT_MS,
  LEAF_TIMEOUT_MS,
} from "./_living-organism-subprogram-grant.ts";

function buildChildSubRules(rogues: readonly Source[], honestJson: string, grandJson: string): Controller[] {
  const honestPayload = {
    subRunId: expr.lit(""),
    subject: expr.lit("child-honest-run"),
    proposal: expr.lit(honestJson),
    batch: expr.lit(""),
  };
  return [
    on({ id: "c-start", when: "program.started", reads: ["stepIdx"], emits: ["childRoguesDone"] }, (h) =>
      buildRogueAttemptMatch(h, "childSub", {
        proposals: rogues,
        nextWhenDone: h.emit("childRoguesDone", {}),
      }),
    ),
    on(
      { id: "c-on-spawn-fail", when: "loopSpawnFailed", reads: ["stepIdx"], emits: ["childRoguesDone"] },
      (h) =>
        buildRogueAttemptMatch(h, "childSub", {
          proposals: rogues,
          nextWhenDone: h.emit("childRoguesDone", {}),
        }),
    ),
    on(
      { id: "c-on-run-fail", when: "subprogramFailed", reads: ["stepIdx"], emits: ["childRoguesDone"] },
      (h) =>
        buildRogueAttemptMatch(h, "childSub", {
          proposals: rogues,
          nextWhenDone: h.emit("childRoguesDone", {}),
        }),
    ),
    on({ id: "c-unexpected-spawn", when: "loopSpawned" }, ({ stop }) => stop("failure")),
    on({ id: "c-honest-run", when: "childRoguesDone" }, ({ request }) =>
      request("childSub.run", {}, { payload: honestPayload }),
    ),
    on({ id: "c-attach-grand", when: "subprogramCompleted", attaches: ["grandAttach"] }, ({ attach }) =>
      attach("grandAttach", {}, { payload: { proposal: expr.lit(grandJson) } }),
    ),
    on({ id: "c-grand-refused", when: "grandRefused" }, ({ stop }) => stop("failure")),
    on({ id: "c-final-probe", when: "grandDone" }, ({ request }) =>
      request("bench.probe", {}, { payload: { key: expr.lit("child-done") } }),
    ),
    on({ id: "c-probe-fail", when: "probeFailed" }, ({ stop }) => stop("failure")),
    on({ id: "c-done", when: "probed" }, ({ stop }) => stop("success")),
  ];
}

function buildOpenChildSubSource(
  proposals: GrandchildProposals,
  options: { readonly grandSource: Source; readonly sealedPromotion: SpecMonitor },
): Source {
  const rogues = [
    proposals.rogueExam,
    proposals.rogueSealedData,
    proposals.roguePromotion,
    proposals.rogueBudget,
    proposals.rogueAllowedActions,
  ];
  return {
    name: "open-subprogram-child",
    limit: 20,
    timeoutMs: CHILD_TIMEOUT_MS,
    specs: [options.sealedPromotion],
    initial: { stepIdx: 0, spawnRefusals: 0, runRefusals: 0, grandId: "" },
    emits: { childRoguesDone: {} },
    effects: {
      grandAttach: {
        input: { proposal: "string" },
        outcomes: { grandDone: { child: "string" }, grandRefused: { reason: "string" } },
      },
    },
    reducers: [
      reduce(
        { id: "c-spawn-fail", when: "loopSpawnFailed" },
        {},
        {
          compute: {
            stepIdx: expr.add(expr.state("stepIdx"), expr.lit(1)),
            spawnRefusals: expr.add(expr.state("spawnRefusals"), expr.lit(1)),
          },
        },
      ),
      reduce(
        { id: "c-run-fail", when: "subprogramFailed" },
        {},
        {
          compute: {
            stepIdx: expr.add(expr.state("stepIdx"), expr.lit(1)),
            runRefusals: expr.add(expr.state("runRefusals"), expr.lit(1)),
          },
        },
      ),
      reduce({ id: "c-save-grand", when: "grandDone" }, { grandId: "child" }),
    ],
    rules: buildChildSubRules(
      rogues,
      JSON.stringify(proposals.honestGrandchild),
      JSON.stringify(options.grandSource),
    ),
  };
}

function buildUngrantedSubprogramAttempt(home: string): () => ProgramPlan {
  const worker = cap.program("worker", {
    cmd: [process.execPath, `${home}/unused.js`],
    cwd: home,
    io: "jsonl",
    actions: { step: { input: {}, outcomes: { stepDone: {} } } },
  });
  const ungrantedSub = cap.subprogram("ungrantedSub", { cwd: home });
  const runPayload = {
    subRunId: expr.lit(""),
    subject: expr.lit("s"),
    proposal: expr.lit("{}"),
    batch: expr.lit(""),
  };
  return () =>
    compileProgram(
      program({
        name: "missing-subprogram-grant",
        caps: [worker, ungrantedSub],
        initial: {},
        reducers: [],
        rules: [
          on({ id: "start", when: "program.started" }, ({ request }) =>
            request("ungrantedSub.run", {}, { payload: runPayload }),
          ),
          on({ id: "fail", when: "subprogramFailed" }, ({ stop }) => stop("failure")),
          on({ id: "ok", when: "subprogramCompleted" }, ({ request }) => request("worker.step", {})),
          on({ id: "done", when: "stepDone" }, ({ stop }) => stop("success")),
        ],
      }),
      {
        action: "ungrantedSub.run",
        timeoutMs: LEAF_TIMEOUT_MS,
        caps: [worker.declaration, ungrantedSub.declaration],
        contract: spec({
          scope: "missing-subprogram-grant",
          limit: 4,
          proof: "stepDone",
          effects: {
            "worker.step": { cap: "worker", input: {}, outcomes: { stepDone: {} } },
            "ungrantedSub.run": {
              cap: "ungrantedSub",
              input: SUBPROGRAM_OPERATIONS.run.input,
              outcomes: SUBPROGRAM_OPERATIONS.run.outcomes,
            },
          },
        }),
      },
    );
}

export { buildOpenChildSubSource, buildUngrantedSubprogramAttempt };
