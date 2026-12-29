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

interface SubprogramOptions {
  readonly cwd?: string;
  readonly cleanupMs?: number;
  readonly dependsOn?: readonly string[];
  readonly realmPolicy?: RealmPolicy;
}

function isSubprogramCapability(cap: Capability): cap is EndpointCapability {
  return cap.kind === "pipe-tool" && cap.endpoint.catalog.adapter === SUBPROGRAM_ADAPTER;
}

function buildSubprogramEndpoint(id: string, config?: SubprogramOptions): Endpoint {
  const outcomes = endpointOutcomes(SUBPROGRAM_OPERATIONS, false);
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
    actions: Object.keys(SUBPROGRAM_OPERATIONS),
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

export type { SubprogramOperations, SubprogramOptions };
export { buildSubprogramDeclaration, isSubprogramCapability, SUBPROGRAM_ADAPTER, SUBPROGRAM_OPERATIONS };
