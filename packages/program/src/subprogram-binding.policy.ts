import type { Capability, Endpoint, EndpointCapability, RealmPolicy } from "./capability-data.types.ts";
import { endpointOutcomes } from "./native-outcomes.policy.ts";

const SUBPROGRAM_ADAPTER = "seatd:subprogram";
const DEFAULT_CLEANUP_MS = 5000;

const SUBPROGRAM_OPERATIONS = {
  run: {
    input: {
      subRunId: "string",
      subject: "string",
      proposal: "string",
      batch: "string",
    },
    outcomes: {
      subprogramCompleted: {
        childRunId: "string",
        disposition: "string",
        batchStatus: "string",
        success: "number",
        loss: "number",
        valuesJson: "string",
      },
      subprogramFailed: {
        childRunId: "string",
        reason: "string",
      },
    },
  },
  spawnLoop: {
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
      loopSpawned: {
        childRunId: "string",
        wakeKey: "string",
      },
      loopSpawnFailed: {
        childRunId: "string",
        reason: "string",
      },
    },
  },
  cancelLoop: {
    input: {
      childRunId: "string",
    },
    outcomes: {
      loopCancelled: {
        childRunId: "string",
      },
      loopCancelFailed: {
        childRunId: "string",
        reason: "string",
      },
    },
  },
} as const;
type SubprogramOperations = typeof SUBPROGRAM_OPERATIONS;
type SubprogramActionName = keyof SubprogramOperations;

interface SubprogramOptions<K extends SubprogramActionName = SubprogramActionName> {
  readonly cwd?: string;
  readonly cleanupMs?: number;
  readonly dependsOn?: readonly string[];
  readonly realmPolicy?: RealmPolicy;
  readonly actions?: readonly K[];
}

function selectSubprogramOperations(
  selected?: readonly SubprogramActionName[],
): Readonly<Record<string, SubprogramOperations[SubprogramActionName]>> {
  if (selected === undefined) {
    return SUBPROGRAM_OPERATIONS;
  }
  const unique = [...new Set(selected)];
  if (unique.length === 0) {
    throw new Error("subprogram capability requires at least one selected action");
  }
  const picked: Record<string, SubprogramOperations[SubprogramActionName]> = {};
  for (const name of unique) {
    const entry = SUBPROGRAM_OPERATIONS[name];
    if (entry === undefined) {
      throw new Error(`Unknown subprogram action: ${String(name)}`);
    }
    picked[name] = entry;
  }
  return picked;
}

function isSubprogramCapability(cap: Capability): cap is EndpointCapability {
  return cap.kind === "pipe-tool" && cap.endpoint.catalog.adapter === SUBPROGRAM_ADAPTER;
}

function buildSubprogramEndpoint(id: string, config?: SubprogramOptions): Endpoint {
  const activeOps = selectSubprogramOperations(config?.actions);
  const outcomes = endpointOutcomes(activeOps, false);
  return {
    template: {
      id,
      argv: ["seatd-subprogram", id],
      cwd: config?.cwd ?? process.cwd(),
      workspace: "isolated",
      adapter: SUBPROGRAM_ADAPTER,
      ...(config?.realmPolicy !== undefined && { realmPolicy: config.realmPolicy }),
    },
    catalog: { adapter: SUBPROGRAM_ADAPTER, revision: "1" },
    actions: Object.keys(activeOps),
    cleanupMs: config?.cleanupMs ?? DEFAULT_CLEANUP_MS,
    ...(Object.keys(outcomes).length > 0 && { outcomes }),
  };
}

function buildSubprogramDeclaration(id: string, config?: SubprogramOptions): EndpointCapability {
  return {
    id,
    kind: "pipe-tool",
    mode: "partitioned",
    endpoint: buildSubprogramEndpoint(id, config),
    ...(config?.dependsOn !== undefined && { dependsOn: config.dependsOn }),
  };
}

export type { SubprogramActionName, SubprogramOperations, SubprogramOptions };
export {
  buildSubprogramDeclaration,
  isSubprogramCapability,
  SUBPROGRAM_ADAPTER,
  SUBPROGRAM_OPERATIONS,
  selectSubprogramOperations,
};
