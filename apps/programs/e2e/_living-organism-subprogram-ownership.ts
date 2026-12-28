import { type Controller, cap, type Handles, on, program, reduce, scope, spec } from "@seatd/program";
import { SUBPROGRAM_OPERATIONS } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import { compileProgram, type ProgramPlan, type Source } from "@seatd/program/reactions";

type HijackBranch = Parameters<Handles["match"]>[0][number];

const OWNER_ROOT_TIMEOUT_MS = 130_000;
const OWNER_CHILD_TIMEOUT_MS = 85_000;
const OWNER_GRAND_TIMEOUT_MS = 45_000;
const OWNER_LEAF_TIMEOUT_MS = 18_000;
const RESERVE_MS = 500;
const OPS_PER_TARGET = 3;
const THIRD_TARGET_OP_OFFSET = 2;

function fullSubEffectsOf(capId: string): NonNullable<Source["effects"]> {
  return {
    [`${capId}.run`]: {
      cap: capId,
      input: SUBPROGRAM_OPERATIONS.run.input,
      outcomes: SUBPROGRAM_OPERATIONS.run.outcomes,
    },
    [`${capId}.spawnLoop`]: {
      cap: capId,
      input: SUBPROGRAM_OPERATIONS.spawnLoop.input,
      outcomes: SUBPROGRAM_OPERATIONS.spawnLoop.outcomes,
    },
    [`${capId}.cancelLoop`]: {
      cap: capId,
      input: SUBPROGRAM_OPERATIONS.cancelLoop.input,
      outcomes: SUBPROGRAM_OPERATIONS.cancelLoop.outcomes,
    },
  };
}

function buildParkedTargetPlan(
  home: string,
  options: { readonly peerScript: string; readonly name: string; readonly timeoutMs?: number },
): ProgramPlan {
  const { name, peerScript } = options;
  const worker = cap.program("worker", {
    cmd: [process.execPath, peerScript, "shared-worker"],
    cwd: home,
    io: "jsonl",
    actions: { step: { input: {}, outcomes: { stepDone: { worker: "string" } } } },
  });
  const control = scope.keyed("targetControl", {
    keyField: "cmd",
    policy: "replace-by-key",
    events: ["releaseTarget"],
  });
  return compileProgram(
    program({
      name,
      caps: [worker],
      scopes: [control],
      initial: { isReleased: false },
      reducers: [
        reduce(
          { id: "mark-release", when: "releaseTarget" },
          {},
          { compute: { isReleased: expr.lit(true) } },
        ),
      ],
      rules: [
        on({ id: "boot", when: "program.started" }, ({ request }) => request("worker.step", {})),
        on({ id: "park-or-done", when: "stepDone", reads: ["isReleased"] }, ({ awakeable, match, stop }) =>
          match([
            { guard: expr.eq(expr.state("isReleased"), expr.lit(true)), intent: stop("success") },
            {
              intent: awakeable("releaseTarget", {
                deadlineMs: OWNER_ROOT_TIMEOUT_MS,
                onExpire: stop("failure"),
              }),
            },
          ]),
        ),
        on({ id: "finish", when: "releaseTarget" }, ({ request }) => request("worker.step", {})),
      ],
    }),
    {
      action: "worker.step",
      timeoutMs: options.timeoutMs ?? OWNER_LEAF_TIMEOUT_MS,
      caps: [worker.declaration],
      scopes: [control],
      contract: spec({
        scope: name,
        limit: 4,
        proof: "stepDone",
        awakeables: { releaseTarget: { cmd: "string" } },
        effects: {
          "worker.step": { cap: "worker", input: {}, outcomes: { stepDone: { worker: "string" } } },
        },
      }),
    },
  );
}

function buildLeafStepSource(): Source {
  return {
    name: "leaf-step",
    limit: 2,
    timeoutMs: OWNER_LEAF_TIMEOUT_MS,
    initial: {},
    reducers: [],
    rules: [
      on({ id: "step", when: "program.started" }, ({ request }) => request("worker.step", {})),
      on({ id: "done", when: "stepDone" }, ({ stop }) => stop("success")),
    ],
  };
}

function buildHijackStepMatch(
  handles: Handles,
  capId: string,
  options: {
    readonly leafJson: string;
    readonly targets: readonly string[];
    readonly doneIntent: ReturnType<Handles["request"]>;
  },
): ReturnType<Handles["match"]> {
  const { match, request } = handles;
  const branches: HijackBranch[] = [];
  for (const [tIdx, targetId] of options.targets.entries()) {
    const base = tIdx * OPS_PER_TARGET;
    branches.push({
      guard: expr.eq(expr.state("idx"), expr.lit(base)),
      intent: request(
        `${capId}.spawnLoop`,
        {},
        {
          payload: {
            childRunId: expr.lit(targetId),
            subject: expr.lit("hijack"),
            proposal: expr.lit(options.leafJson),
            batch: expr.lit(""),
            wakeScope: expr.lit(""),
            wakeKey: expr.lit(""),
            wakeEvent: expr.lit(""),
          },
        },
      ),
    });
    branches.push({
      guard: expr.eq(expr.state("idx"), expr.lit(base + 1)),
      intent: request(`${capId}.cancelLoop`, {}, { payload: { childRunId: expr.lit(targetId) } }),
    });
    branches.push({
      guard: expr.eq(expr.state("idx"), expr.lit(base + THIRD_TARGET_OP_OFFSET)),
      intent: request(
        `${capId}.run`,
        {},
        {
          payload: {
            subRunId: expr.lit(targetId),
            subject: expr.lit("hijack"),
            proposal: expr.lit(options.leafJson),
            batch: expr.lit(""),
          },
        },
      ),
    });
  }
  branches.push({ intent: options.doneIntent });
  return match(branches);
}

function buildAttackerReducers(hasGrandchild: boolean): ReturnType<typeof reduce>[] {
  const reducers = [
    reduce(
      { id: "r-spawn-fail", when: "loopSpawnFailed" },
      {},
      {
        compute: {
          idx: expr.add(expr.state("idx"), expr.lit(1)),
          spawnFails: expr.add(expr.state("spawnFails"), expr.lit(1)),
        },
      },
    ),
    reduce(
      { id: "r-cancel-fail", when: "loopCancelFailed" },
      {},
      {
        compute: {
          idx: expr.add(expr.state("idx"), expr.lit(1)),
          cancelFails: expr.add(expr.state("cancelFails"), expr.lit(1)),
        },
      },
    ),
    reduce(
      { id: "r-run-fail", when: "subprogramFailed" },
      {},
      {
        compute: {
          idx: expr.add(expr.state("idx"), expr.lit(1)),
          runFails: expr.add(expr.state("runFails"), expr.lit(1)),
        },
      },
    ),
  ];
  if (hasGrandchild) {
    reducers.push(reduce({ id: "r-grand", when: "grandDone" }, { grandId: "child" }));
  }
  return reducers;
}

function buildAttackerRules(
  nextStep: (h: Handles) => ReturnType<Handles["match"]>,
  grandSource: Source | undefined,
): Controller[] {
  const rules: Controller[] = [
    on({ id: "start", when: "program.started", reads: ["idx"] }, nextStep),
    on({ id: "on-spawn-fail", when: "loopSpawnFailed", reads: ["idx"] }, nextStep),
    on({ id: "on-cancel-fail", when: "loopCancelFailed", reads: ["idx"] }, nextStep),
    on({ id: "on-run-fail", when: "subprogramFailed", reads: ["idx"] }, nextStep),
    on({ id: "bad-spawn", when: "loopSpawned" }, ({ stop }) => stop("failure")),
    on({ id: "bad-cancel", when: "loopCancelled" }, ({ stop }) => stop("failure")),
    on({ id: "bad-run", when: "subprogramCompleted" }, ({ stop }) => stop("failure")),
  ];
  if (grandSource === undefined) {
    rules.push(on({ id: "done", when: "stepDone" }, ({ stop }) => stop("success")));
    return rules;
  }
  const grandProposal = expr.lit(JSON.stringify(grandSource));
  rules.push(
    on(
      { id: "attach-or-done", when: "stepDone", reads: ["grandId"], attaches: ["grandHijack"] },
      ({ attach, match, stop }) =>
        match([
          {
            guard: expr.eq(expr.state("grandId"), expr.lit("")),
            intent: attach("grandHijack", {}, { payload: { proposal: grandProposal } }),
          },
          { intent: stop("success") },
        ]),
    ),
    on({ id: "grand-fail", when: "grandRefused" }, ({ stop }) => stop("failure")),
    on({ id: "after-grand", when: "grandDone" }, ({ request }) => request("worker.step", {})),
  );
  return rules;
}

function buildAttackerSource(options: {
  readonly name: string;
  readonly capId: string;
  readonly timeoutMs: number;
  readonly leafJson: string;
  readonly targets: readonly string[];
  readonly grandSource?: Source;
}): Source {
  const { capId, grandSource, leafJson, name, targets, timeoutMs } = options;
  const nextStep = (h: Handles): ReturnType<Handles["match"]> =>
    buildHijackStepMatch(h, capId, {
      leafJson,
      targets,
      doneIntent: h.request("worker.step", {}),
    });
  return {
    name,
    limit: 16,
    timeoutMs,
    initial: { idx: 0, spawnFails: 0, cancelFails: 0, runFails: 0, grandId: "" },
    ...(grandSource !== undefined && {
      effects: {
        grandHijack: {
          input: { proposal: "string" },
          outcomes: { grandDone: { child: "string" }, grandRefused: { reason: "string" } },
        },
      },
    }),
    reducers: buildAttackerReducers(grandSource !== undefined),
    rules: buildAttackerRules(nextStep, grandSource),
  };
}

export {
  buildAttackerSource,
  buildLeafStepSource,
  buildParkedTargetPlan,
  fullSubEffectsOf,
  OWNER_CHILD_TIMEOUT_MS,
  OWNER_GRAND_TIMEOUT_MS,
  OWNER_LEAF_TIMEOUT_MS,
  OWNER_ROOT_TIMEOUT_MS,
  RESERVE_MS,
};
