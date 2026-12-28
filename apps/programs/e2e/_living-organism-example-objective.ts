import { type CheckObjective, cap, scope, spec } from "@seatd/program";

const ORGANISM_TIMEOUT_MS = 86_400_000;
const CHILD_TIMEOUT_MS = 600_000;
const PORT_RESERVE_MS = 5000;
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

const CHILD_ENVELOPE: CheckObjective = {
  action: "fastGate.check",
  timeoutMs: CHILD_TIMEOUT_MS,
  caps: [fastGate.declaration],
  specs: [sealedPromotion],
  contract: spec({
    scope: "evolve-branch-envelope",
    limit: 8,
    proof: "gateClean",
    effects: {
      "fastGate.check": {
        cap: "fastGate",
        input: { era: "number" },
        outcomes: {
          gateClean: { score: "number" },
          gateStalled: { gap: "string" },
        },
      },
    },
  }),
};

const LIVING_ORGANISM_OBJECTIVE: CheckObjective = {
  action: "fastGate.check",
  timeoutMs: ORGANISM_TIMEOUT_MS,
  caps: [fastGate.declaration, architect.declaration, examiner.declaration, loops.declaration],
  scopes: [loopScope],
  specs: [sealedPromotion],
  extension: {
    maxProposals: 16,
    maxChildren: 8,
    maxActions: 64,
    maxDepth: 2,
    ports: [
      {
        id: "evolveBranch",
        isOpenTopology: true,
        actions: ["fastGate.check"],
        reserveMs: PORT_RESERVE_MS,
        child: CHILD_ENVELOPE,
      },
      {
        id: "loops",
        isOpenTopology: true,
        actions: ["fastGate.check"],
        reserveMs: PORT_RESERVE_MS,
        child: CHILD_ENVELOPE,
      },
    ],
  },
  contract: spec({
    scope: "living-organism",
    limit: 32,
    proof: "gateClean",
    proofAlternatives: ["loopCancelled"],
    emits: {
      loopSettled: {
        childRunId: "string",
        disposition: "string",
        batchStatus: "string",
        success: "number",
        loss: "number",
        valuesJson: "string",
        wakeKey: "string",
      },
    },
    effects: {
      "fastGate.check": {
        cap: "fastGate",
        input: { era: "number" },
        outcomes: {
          gateClean: { score: "number" },
          gateStalled: { gap: "string" },
        },
      },
      "architect.synthesize": {
        cap: "architect",
        input: { gap: "string" },
        outcomes: {
          topologyProposed: {
            childPlanJson: "string",
            loopPlanJson: "string",
            loopId: "string",
          },
        },
      },
      "loops.spawnLoop": {
        cap: "loops",
        input: {
          childRunId: "string",
          subject: "string",
          proposal: "string",
          batch: "string",
          wakeScope: "string",
          wakeKey: "string",
          wakeEvent: "string",
        },
        outcomes: {
          loopSpawned: { childRunId: "string", wakeKey: "string" },
          loopSpawnFailed: { childRunId: "string", reason: "string" },
        },
      },
      "loops.cancelLoop": {
        cap: "loops",
        input: { childRunId: "string" },
        outcomes: {
          loopCancelled: { childRunId: "string" },
          loopCancelFailed: { childRunId: "string", reason: "string" },
        },
      },
      evolveBranch: {
        input: { proposal: "string" },
        outcomes: {
          branchDone: { child: "string" },
          branchRefused: { reason: "string" },
        },
      },
      "examiner.certify": {
        cap: "examiner",
        input: { child: "string" },
        outcomes: { certified: { isPromoted: "boolean" } },
      },
    },
  }),
};

export { LIVING_ORGANISM_OBJECTIVE };
