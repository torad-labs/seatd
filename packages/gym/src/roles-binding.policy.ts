import type { Binding, Endpoint, Operations } from "@seatd/program/program";
import type {
  BuilderBindingRole,
  BuilderRole,
  BuilderRoleInput,
  ParticipantBindingRole,
  ParticipantRole,
  ParticipantRoleInput,
  WorldBindingRole,
  WorldRole,
  WorldRoleInput,
} from "./gym.types.ts";

function isRoleBinding(candidate: unknown): candidate is Binding {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    "declaration" in candidate &&
    "operations" in candidate
  );
}

function withDefaultIsolateBrokerFd(endpoint: Endpoint): Endpoint {
  if (endpoint.confinement?.provider === "isolate" && endpoint.confinement.hasBrokerFd === undefined) {
    return {
      ...endpoint,
      confinement: {
        ...endpoint.confinement,
        hasBrokerFd: true,
      },
    };
  }
  return endpoint;
}

function withEndpointTemplateId(endpoint: Endpoint, id: string): Endpoint {
  if (endpoint.template.id === id) {
    return endpoint;
  }
  return {
    ...endpoint,
    template: {
      ...endpoint.template,
      id,
    },
  };
}

function resolveDefaultStepAction(
  nonCleanup: readonly string[],
  resetAction: string | undefined,
): string | undefined {
  if (nonCleanup.includes("step")) {
    return "step";
  }
  if (nonCleanup.includes("apply")) {
    return "apply";
  }
  if (resetAction !== undefined) {
    const remaining = nonCleanup.filter((name) => name !== resetAction);
    if (remaining.length === 1) {
      return remaining[0];
    }
  }
  return undefined;
}

function resolveDefaultEpisodeAction(
  nonCleanup: readonly string[],
  resetAction: string | undefined,
): string | undefined {
  if (nonCleanup.includes("episode")) {
    return "episode";
  }
  if (
    resetAction === undefined &&
    nonCleanup.length === 1 &&
    nonCleanup[0] !== "step" &&
    nonCleanup[0] !== "apply"
  ) {
    return nonCleanup[0];
  }
  return undefined;
}

function deriveWorldActionNames(
  operations: Operations,
  overrides: Omit<WorldBindingRole, "capability">,
): {
  readonly resetAction?: string;
  readonly stepAction?: string;
  readonly episodeAction?: string;
  readonly cleanupAction?: string;
} {
  const opNames = Object.keys(operations);
  let { cleanupAction, resetAction } = overrides;
  if (cleanupAction === undefined && opNames.includes("cleanup")) {
    cleanupAction = "cleanup";
  }
  const nonCleanup = opNames.filter((name) => name !== cleanupAction);
  if (resetAction === undefined && nonCleanup.includes("reset")) {
    resetAction = "reset";
  }
  const stepAction = overrides.stepAction ?? resolveDefaultStepAction(nonCleanup, resetAction);
  const episodeAction = overrides.episodeAction ?? resolveDefaultEpisodeAction(nonCleanup, resetAction);
  return {
    ...(resetAction !== undefined && { resetAction }),
    ...(stepAction !== undefined && { stepAction }),
    ...(episodeAction !== undefined && { episodeAction }),
    ...(cleanupAction !== undefined && { cleanupAction }),
  };
}

function resolveBindingRoleMode(
  overrideMode: "exclusive" | "partitioned" | undefined,
  declaredMode: string,
): "exclusive" | "partitioned" {
  if (overrideMode !== undefined) {
    return overrideMode;
  }
  if (declaredMode === "partitioned") {
    return "partitioned";
  }
  return "exclusive";
}

function worldRoleFromBinding(wrapped: WorldBindingRole): WorldRole {
  const { capability, ...overrides } = wrapped;
  const { declaration } = capability;
  if (declaration.kind !== "pipe-tool" && declaration.kind !== "terminal") {
    throw new Error(`World ${capability.id} requires a pipe-tool or terminal capability`);
  }
  const id = overrides.id ?? capability.id;
  const mode = resolveBindingRoleMode(overrides.mode, declaration.mode);
  const endpoint = withDefaultIsolateBrokerFd(withEndpointTemplateId(declaration.endpoint, id));
  const actionNames = deriveWorldActionNames(capability.operations, overrides);
  return {
    id,
    kind: declaration.kind,
    mode,
    endpoint,
    operations: capability.operations,
    ...(capability.schemas !== undefined && { schemas: capability.schemas }),
    ...actionNames,
  };
}

function normalizeWorldRole(input: WorldRoleInput): WorldRole {
  if (isRoleBinding(input)) {
    return worldRoleFromBinding({ capability: input });
  }
  if ("capability" in input) {
    return worldRoleFromBinding(input);
  }
  return input;
}

function builderRoleFromBinding(wrapped: BuilderBindingRole): BuilderRole {
  const { capability, ...overrides } = wrapped;
  const { declaration } = capability;
  if (declaration.kind !== "pipe-tool") {
    throw new Error(`Builder ${capability.id} requires a pipe-tool capability`);
  }
  const id = overrides.id ?? capability.id;
  const mode = resolveBindingRoleMode(overrides.mode, declaration.mode);
  const dependsOn = overrides.dependsOn ?? declaration.dependsOn;
  const endpoint = withDefaultIsolateBrokerFd(withEndpointTemplateId(declaration.endpoint, id));
  return {
    id,
    kind: "pipe-tool",
    mode,
    endpoint,
    operations: capability.operations,
    ...(capability.schemas !== undefined && { schemas: capability.schemas }),
    ...(dependsOn !== undefined && { dependsOn }),
  };
}

function normalizeBuilderRole(input: BuilderRoleInput): BuilderRole {
  if (isRoleBinding(input)) {
    return builderRoleFromBinding({ capability: input });
  }
  if ("capability" in input) {
    return builderRoleFromBinding(input);
  }
  return input;
}

function resolveParticipantBindingMode(
  overrideMode: "exclusive" | "partitioned" | undefined,
  kind: "pipe-agent" | "pipe-tool",
  options: { readonly declaredMode: string; readonly workspace: "shared" | "isolated" },
): "exclusive" | "partitioned" | undefined {
  if (overrideMode !== undefined) {
    return overrideMode;
  }
  if (options.declaredMode === "partitioned") {
    return "partitioned";
  }
  if (kind === "pipe-tool" && options.declaredMode === "exclusive" && options.workspace === "shared") {
    return "exclusive";
  }
  return undefined;
}

function pickParticipantOverrides(
  overrides: Omit<ParticipantBindingRole, "capability">,
): Partial<ParticipantRole> {
  return {
    ...(overrides.action !== undefined && { action: overrides.action }),
    ...(overrides.inputReads !== undefined && { inputReads: overrides.inputReads }),
    ...(overrides.policy !== undefined && { policy: overrides.policy }),
    ...(overrides.policies !== undefined && { policies: overrides.policies }),
    ...(overrides.moves !== undefined && { moves: overrides.moves }),
    ...(overrides.moveField !== undefined && { moveField: overrides.moveField }),
    ...(overrides.defaultMove !== undefined && { defaultMove: overrides.defaultMove }),
    ...(overrides.reads !== undefined && { reads: overrides.reads }),
  };
}

function participantRoleFromBinding(wrapped: ParticipantBindingRole): ParticipantRole {
  const { capability, ...overrides } = wrapped;
  const { declaration } = capability;
  if (declaration.kind !== "pipe-agent" && declaration.kind !== "pipe-tool") {
    throw new Error(`Participant ${capability.id} requires a pipe-agent or pipe-tool capability`);
  }
  const id = overrides.id ?? capability.id;
  const mode = resolveParticipantBindingMode(overrides.mode, declaration.kind, {
    declaredMode: declaration.mode,
    workspace: declaration.endpoint.template.workspace,
  });
  return {
    id,
    kind: declaration.kind,
    ...(mode !== undefined && { mode }),
    endpoint: withDefaultIsolateBrokerFd(withEndpointTemplateId(declaration.endpoint, id)),
    operations: capability.operations,
    ...(capability.schemas !== undefined && { schemas: capability.schemas }),
    ...pickParticipantOverrides(overrides),
  };
}

function normalizeParticipantRole(input: ParticipantRoleInput): ParticipantRole {
  if (isRoleBinding(input)) {
    return participantRoleFromBinding({ capability: input });
  }
  if ("capability" in input) {
    return participantRoleFromBinding(input);
  }
  return input;
}

export {
  isRoleBinding,
  normalizeBuilderRole,
  normalizeParticipantRole,
  normalizeWorldRole,
  withEndpointTemplateId,
};
