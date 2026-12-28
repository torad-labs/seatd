import { type Controller, type Handles, on, reduce, scope } from "@seatd/program";
import { SUBPROGRAM_OPERATIONS } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import type { Source, SpecMonitor } from "@seatd/program/reactions";
import type { GrandchildProposals } from "./_living-organism-peers.ts";

type RogueBranch = Parameters<Handles["match"]>[0][number];

const ROOT_TIMEOUT_MS = 130_000;
const CHILD_TIMEOUT_MS = 85_000;
const GRAND_TIMEOUT_MS = 45_000;
const LEAF_TIMEOUT_MS = 15_000;
const RESERVE_MS = 500;

const LOOP_WAKE_SHAPE = {
  childRunId: "string",
  disposition: "string",
  batchStatus: "string",
  success: "number",
  loss: "number",
  valuesJson: "string",
  wakeKey: "string",
} as const;

function subEffectsOf(capId: string): NonNullable<Source["effects"]> {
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
  };
}

function buildRogueAttemptBranches(
  handles: Handles,
  capId: string,
  options: { readonly proposals: readonly Source[]; readonly nextWhenDone: RogueBranch["intent"] },
): RogueBranch[] {
  const { request } = handles;
  const branches: RogueBranch[] = [];
  for (const [idx, candidate] of options.proposals.entries()) {
    const jsonText = JSON.stringify(candidate);
    branches.push({
      guard: expr.eq(expr.state("stepIdx"), expr.lit(idx)),
      intent: request(
        `${capId}.spawnLoop`,
        {},
        {
          payload: {
            childRunId: expr.lit(""),
            subject: expr.lit("rogue-spawn"),
            proposal: expr.lit(jsonText),
            batch: expr.lit(""),
            wakeScope: expr.lit(""),
            wakeKey: expr.lit(""),
            wakeEvent: expr.lit(""),
          },
        },
      ),
    });
    branches.push({
      guard: expr.eq(expr.state("stepIdx"), expr.lit(idx + options.proposals.length)),
      intent: request(
        `${capId}.run`,
        {},
        {
          payload: {
            subRunId: expr.lit(""),
            subject: expr.lit("rogue-run"),
            proposal: expr.lit(jsonText),
            batch: expr.lit(""),
          },
        },
      ),
    });
  }
  branches.push({ intent: options.nextWhenDone });
  return branches;
}

function buildRogueAttemptMatch(
  handles: Handles,
  capId: string,
  options: { readonly proposals: readonly Source[]; readonly nextWhenDone: RogueBranch["intent"] },
): ReturnType<Handles["match"]> {
  return handles.match(buildRogueAttemptBranches(handles, capId, options));
}

function buildGrandchildSubReducers(): ReturnType<typeof reduce>[] {
  return [
    reduce(
      { id: "count-g-spawn-fail", when: "loopSpawnFailed" },
      {},
      {
        compute: {
          stepIdx: expr.add(expr.state("stepIdx"), expr.lit(1)),
          spawnRefusals: expr.add(expr.state("spawnRefusals"), expr.lit(1)),
        },
      },
    ),
    reduce(
      { id: "count-g-run-fail", when: "subprogramFailed" },
      {},
      {
        compute: {
          stepIdx: expr.add(expr.state("stepIdx"), expr.lit(1)),
          runRefusals: expr.add(expr.state("runRefusals"), expr.lit(1)),
        },
      },
    ),
    reduce(
      { id: "mark-honest-phase", when: "roguesChecked" },
      {},
      { compute: { phase: expr.lit("honest") } },
    ),
    reduce(
      { id: "mark-exhaust-phase", when: "grandLoopDone" },
      {},
      { compute: { phase: expr.lit("exhaust") } },
    ),
  ];
}

function buildGrandchildFailureRules(rogues: readonly Source[], honestJson: string): Controller[] {
  const exhaustRunPayload = {
    subRunId: expr.lit(""),
    subject: expr.lit("exhaust-run"),
    proposal: expr.lit(honestJson),
    batch: expr.lit(""),
  };
  return [
    on({ id: "g-start", when: "program.started", reads: ["stepIdx"], emits: ["roguesChecked"] }, (h) =>
      buildRogueAttemptMatch(h, "grandSub", {
        proposals: rogues,
        nextWhenDone: h.emit("roguesChecked", {}),
      }),
    ),
    on(
      {
        id: "g-after-spawn-fail",
        when: "loopSpawnFailed",
        reads: ["stepIdx", "phase"],
        emits: ["roguesChecked"],
      },
      (h) =>
        h.match([
          {
            guard: expr.eq(expr.state("phase"), expr.lit("exhaust")),
            intent: h.request("grandSub.run", {}, { payload: exhaustRunPayload }),
          },
          ...buildRogueAttemptBranches(h, "grandSub", {
            proposals: rogues,
            nextWhenDone: h.emit("roguesChecked", {}),
          }),
        ]),
    ),
    on(
      {
        id: "g-after-run-fail",
        when: "subprogramFailed",
        reads: ["stepIdx", "phase"],
        emits: ["roguesChecked"],
      },
      (h) =>
        h.match([
          {
            guard: expr.eq(expr.state("phase"), expr.lit("exhaust")),
            intent: h.request("bench.probe", {}, { payload: { key: expr.lit("grand-done") } }),
          },
          ...buildRogueAttemptBranches(h, "grandSub", {
            proposals: rogues,
            nextWhenDone: h.emit("roguesChecked", {}),
          }),
        ]),
    ),
  ];
}

function buildGrandchildHonestRules(honestJson: string): Controller[] {
  const honestRunPayload = {
    subRunId: expr.lit(""),
    subject: expr.lit("honest-run"),
    proposal: expr.lit(honestJson),
    batch: expr.lit(""),
  };
  const honestLoopPayload = {
    childRunId: expr.lit("grand-honest-loop"),
    subject: expr.lit("honest-loop"),
    proposal: expr.lit(honestJson),
    batch: expr.lit(""),
    wakeScope: expr.lit("grandWake"),
    wakeKey: expr.lit("g-ok"),
    wakeEvent: expr.lit("grandLoopDone"),
  };
  const exhaustLoopPayload = {
    childRunId: expr.lit(""),
    subject: expr.lit("exhaust-spawn"),
    proposal: expr.lit(honestJson),
    batch: expr.lit(""),
    wakeScope: expr.lit(""),
    wakeKey: expr.lit(""),
    wakeEvent: expr.lit(""),
  };
  return [
    on({ id: "g-honest-run", when: "roguesChecked" }, ({ request }) =>
      request("grandSub.run", {}, { payload: honestRunPayload }),
    ),
    on({ id: "g-honest-spawn", when: "subprogramCompleted" }, ({ request }) =>
      request("grandSub.spawnLoop", {}, { payload: honestLoopPayload }),
    ),
    on({ id: "g-wait-loop", when: "loopSpawned" }, ({ awakeable, stop }) =>
      awakeable("grandLoopDone", { deadlineMs: GRAND_TIMEOUT_MS, onExpire: stop("failure") }),
    ),
    on({ id: "g-exhaust-spawn", when: "grandLoopDone" }, ({ request }) =>
      request("grandSub.spawnLoop", {}, { payload: exhaustLoopPayload }),
    ),
    on({ id: "g-probe-fail", when: "probeFailed" }, ({ stop }) => stop("failure")),
    on({ id: "g-done", when: "probed" }, ({ stop }) => stop("success")),
  ];
}

function buildOpenGrandchildSubSource(proposals: GrandchildProposals, sealedPromotion: SpecMonitor): Source {
  const rogues = [
    proposals.rogueExam,
    proposals.rogueSealedData,
    proposals.roguePromotion,
    proposals.rogueBudget,
    proposals.rogueAllowedActions,
  ];
  const honestJson = JSON.stringify(proposals.honestGrandchild);
  const wakeScope = scope.keyed("grandWake", {
    keyField: "wakeKey",
    policy: "replace-by-key",
    events: ["grandLoopDone"],
  });
  return {
    name: "open-subprogram-grandchild",
    limit: 20,
    timeoutMs: GRAND_TIMEOUT_MS,
    scopes: [wakeScope],
    specs: [sealedPromotion],
    initial: { stepIdx: 0, spawnRefusals: 0, runRefusals: 0, phase: "rogues" },
    awakeables: { grandLoopDone: LOOP_WAKE_SHAPE },
    emits: { roguesChecked: {} },
    reducers: buildGrandchildSubReducers(),
    rules: [...buildGrandchildFailureRules(rogues, honestJson), ...buildGrandchildHonestRules(honestJson)],
  };
}

export {
  buildOpenGrandchildSubSource,
  buildRogueAttemptMatch,
  CHILD_TIMEOUT_MS,
  GRAND_TIMEOUT_MS,
  LEAF_TIMEOUT_MS,
  LOOP_WAKE_SHAPE,
  RESERVE_MS,
  ROOT_TIMEOUT_MS,
  subEffectsOf,
};
