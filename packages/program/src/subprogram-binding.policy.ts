import type { Endpoint, EndpointCapability, RealmPolicy } from "./capability-data.types.ts";
import { endpointOutcomes } from "./native-outcomes.policy.ts";

const SUBPROGRAM_ADAPTER = "seatd:subprogram";
const DEFAULT_CLEANUP_MS = 5000;

interface SubprogramOperationMap {
  readonly run: {
    readonly input: {
      readonly subRunId: "string";
      readonly subject: "string";
      readonly proposal: "string";
      readonly batch: "string";
    };
    readonly outcomes: {
      readonly subprogramCompleted: {
        readonly childRunId: "string";
        readonly disposition: "string";
        readonly batchStatus: "string";
        readonly success: "number";
        readonly loss: "number";
        readonly valuesJson: "string";
      };
      readonly subprogramFailed: {
        readonly childRunId: "string";
        readonly reason: "string";
      };
    };
  };
  readonly spawnLoop: {
    readonly input: {
      readonly childRunId: "string";
      readonly subject: "string";
      readonly proposal: "string";
      readonly batch: "string";
      readonly wakeScope: "string";
      readonly wakeKey: "string";
      readonly wakeEvent: "string";
    };
    readonly outcomes: {
      readonly loopSpawned: {
        readonly childRunId: "string";
        readonly wakeKey: "string";
      };
      readonly loopSpawnFailed: {
        readonly childRunId: "string";
        readonly reason: "string";
      };
    };
  };
  readonly cancelLoop: {
    readonly input: {
      readonly childRunId: "string";
    };
    readonly outcomes: {
      readonly loopCancelled: {
        readonly childRunId: "string";
      };
      readonly loopCancelFailed: {
        readonly childRunId: "string";
        readonly reason: "string";
      };
    };
  };
}

type SubprogramOperations = Pick<SubprogramOperationMap, "run" | "spawnLoop" | "cancelLoop">;

const SUBPROGRAM_OPERATIONS: SubprogramOperations = {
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
};

interface SubprogramOptions {
  readonly cwd?: string;
  readonly cleanupMs?: number;
  readonly dependsOn?: readonly string[];
  readonly realmPolicy?: RealmPolicy;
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
export { buildSubprogramDeclaration, SUBPROGRAM_ADAPTER, SUBPROGRAM_OPERATIONS };
