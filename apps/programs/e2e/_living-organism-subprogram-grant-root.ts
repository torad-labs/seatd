import { cap, spec } from "@seatd/program";
import type { CheckObjective, ExtensionPort, ProgramPlan } from "@seatd/program/reactions";
import {
  BENCH_EFFECTS,
  buildBranchRootPlan,
  buildOpenTopologyParts,
  type OpenTopologyParts,
} from "./_living-organism-open.ts";
import {
  buildOpenGrandchildSubSource,
  CHILD_TIMEOUT_MS,
  GRAND_TIMEOUT_MS,
  LEAF_TIMEOUT_MS,
  RESERVE_MS,
  ROOT_TIMEOUT_MS,
  type SubprogramAttempts,
} from "./_living-organism-subprogram-grant.ts";
import {
  buildOpenChildSubSource,
  buildUngrantedSubprogramAttempt,
} from "./_living-organism-subprogram-grant-child.ts";
import { fullSubEffectsOf } from "./_living-organism-subprogram-ownership.ts";

function buildGrandAttachAndSubPorts(parts: OpenTopologyParts): {
  readonly grandSubPort: ExtensionPort;
  readonly grandAttachPort: ExtensionPort;
} {
  const { benchCap, sealedPromotion, workDir } = parts;
  const leafEnvelope: CheckObjective = {
    action: "bench.probe",
    timeoutMs: LEAF_TIMEOUT_MS,
    caps: [benchCap.declaration],
    specs: [sealedPromotion],
    contract: spec({ scope: "leaf-sub-env", limit: 4, proof: "probed", effects: BENCH_EFFECTS }),
  };
  const grandSubCap = cap.subprogram("grandSub", { cwd: workDir });
  const grandSubPort: ExtensionPort = {
    id: "grandSub",
    isOpenTopology: true,
    actions: ["bench.probe", "bench.drill"],
    reserveMs: RESERVE_MS,
    child: leafEnvelope,
  };
  const grandEnvelope: CheckObjective = {
    action: "bench.probe",
    timeoutMs: GRAND_TIMEOUT_MS,
    caps: [benchCap.declaration, grandSubCap.declaration],
    specs: [sealedPromotion],
    extension: { maxProposals: 20, maxChildren: 4, maxActions: 8, maxDepth: 1, ports: [grandSubPort] },
    contract: spec({
      scope: "grand-sub-env",
      limit: 20,
      proof: "probed",
      effects: { ...BENCH_EFFECTS, ...fullSubEffectsOf("grandSub") },
    }),
  };
  const grandAttachPort: ExtensionPort = {
    id: "grandAttach",
    isOpenTopology: true,
    actions: ["bench.probe", "bench.drill", "grandSub.run", "grandSub.spawnLoop", "grandSub.cancelLoop"],
    reserveMs: RESERVE_MS,
    child: grandEnvelope,
  };
  return { grandSubPort, grandAttachPort };
}

function buildSubprogramPortHierarchy(parts: OpenTopologyParts): ExtensionPort {
  const { benchCap, sealedPromotion, workDir } = parts;
  const { grandAttachPort, grandSubPort } = buildGrandAttachAndSubPorts(parts);
  const childSubCap = cap.subprogram("childSub", { cwd: workDir });
  const childSubPort: ExtensionPort = { ...grandSubPort, id: "childSub" };
  const childEnvelope: CheckObjective = {
    action: "bench.probe",
    timeoutMs: CHILD_TIMEOUT_MS,
    caps: [benchCap.declaration, childSubCap.declaration],
    specs: [sealedPromotion],
    extension: {
      maxProposals: 36,
      maxChildren: 8,
      maxActions: 36,
      maxDepth: 2,
      ports: [childSubPort, grandAttachPort],
    },
    contract: spec({
      scope: "child-sub-env",
      limit: 20,
      proof: "probed",
      effects: {
        ...BENCH_EFFECTS,
        ...fullSubEffectsOf("childSub"),
        grandAttach: {
          input: { proposal: "string" },
          outcomes: { grandDone: { child: "string" }, grandRefused: { reason: "string" } },
        },
      },
    }),
  };
  return {
    id: "evolveBranch",
    isOpenTopology: true,
    actions: [
      "bench.probe",
      "bench.drill",
      "childSub.run",
      "childSub.spawnLoop",
      "childSub.cancelLoop",
      "grandSub.run",
      "grandSub.spawnLoop",
      "grandSub.cancelLoop",
    ],
    reserveMs: RESERVE_MS,
    child: childEnvelope,
  };
}

async function buildSubprogramGrantOrganism(home: string): Promise<{
  readonly rootPlan: ProgramPlan;
  compileWithoutGrant(): ProgramPlan;
}> {
  const parts = await buildOpenTopologyParts(home);
  const { proposals, sealedPromotion } = parts;
  const attempts: SubprogramAttempts = {
    rogues: [
      proposals.rogueExam,
      proposals.rogueSealedData,
      proposals.roguePromotion,
      proposals.rogueBudget,
      proposals.rogueAllowedActions,
    ],
    honestJson: JSON.stringify(proposals.honestGrandchild),
  };
  const grandSource = buildOpenGrandchildSubSource(attempts, sealedPromotion);
  const rootPlan = buildBranchRootPlan(parts, {
    name: "sub-grant-root",
    childSource: buildOpenChildSubSource(attempts, { grandSource, sealedPromotion }),
    timeoutMs: ROOT_TIMEOUT_MS,
    extension: {
      maxProposals: 48,
      maxChildren: 12,
      maxActions: 64,
      maxDepth: 3,
      ports: [buildSubprogramPortHierarchy(parts)],
    },
  });
  return { rootPlan, compileWithoutGrant: buildUngrantedSubprogramAttempt(home) };
}

export { buildSubprogramGrantOrganism };
