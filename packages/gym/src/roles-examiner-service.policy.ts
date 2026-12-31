import { computeDrainOrder } from "@seatd/program/cluster";
import { compareKey } from "@seatd/program/field-schema";
import {
  type Capability,
  type ClusterSpec,
  type EndpointCapability,
  type Operations,
  type SchemaRegistry,
  type ServiceCapability,
  type SpecMonitor,
  spec,
} from "@seatd/program/program";
import { findSealedActionCollision } from "./boundary.ts";
import type {
  BuilderRole,
  EnvironmentConfig,
  ExaminerBindingRole,
  ExaminerRole,
  ExaminerRoleInput,
  ServiceBindingRole,
  ServiceRole,
  ServiceRoleInput,
} from "./gym.types.ts";
import { isRoleBinding, withEndpointTemplateId } from "./roles-binding.policy.ts";

function isPositiveInt(amount: number): boolean {
  return Number.isSafeInteger(amount) && amount > 0;
}

function isNonEmptyString(candidate: unknown): candidate is string {
  return typeof candidate === "string" && candidate.trim().length > 0;
}

function serviceRoleFromDeclaration(
  declaration: ServiceCapability,
  dependsOn: readonly string[] | undefined,
): ServiceRole {
  return {
    id: declaration.id,
    ...(declaration.serviceId !== undefined && { serviceId: declaration.serviceId }),
    ...(declaration.namespace !== undefined && { namespace: declaration.namespace }),
    ...(declaration.snapshot !== undefined && { snapshot: declaration.snapshot }),
    ...(declaration.lease !== undefined && { lease: declaration.lease }),
    revision: declaration.revision,
    capacity: declaration.capacity,
    queue: declaration.queue,
    actions: declaration.actions,
    ...(declaration.endpoint !== undefined && { endpoint: declaration.endpoint }),
    ...(dependsOn !== undefined && { dependsOn }),
  };
}

function serviceRoleFromBinding(wrapped: ServiceBindingRole): ServiceRole {
  const { capability, dependsOn: overrideDeps } = wrapped;
  const { declaration } = capability;
  if (declaration.kind !== "service") {
    throw new Error(`Service role ${capability.id} requires a cap.service capability`);
  }
  return {
    ...serviceRoleFromDeclaration(declaration, overrideDeps ?? declaration.dependsOn),
    operations: capability.operations,
    ...(capability.schemas !== undefined && { schemas: capability.schemas }),
  };
}

function normalizeServiceRole(input: ServiceRoleInput): ServiceRole {
  if (isRoleBinding(input)) {
    return serviceRoleFromBinding({ capability: input });
  }
  if ("capability" in input) {
    return serviceRoleFromBinding(input);
  }
  if ("kind" in input && input.kind === "service") {
    return serviceRoleFromDeclaration(input, input.dependsOn);
  }
  return input;
}

function buildSynthesizedExaminerMonitor(
  id: string,
  operations: Operations,
  options: { readonly passOutcome?: string; readonly failOutcomes?: readonly string[] },
): SpecMonitor {
  const opsByName = new Map(Object.entries(operations));
  const [firstOp] = [...opsByName.values()];
  const primaryOp = opsByName.get("grade") ?? firstOp;
  const outcomeKeys = Object.keys(primaryOp?.outcomes ?? {});
  const [firstOutcome] = outcomeKeys;
  const passEvent = options.passOutcome ?? primaryOp?.success ?? firstOutcome ?? "closed";
  const opFailures = options.failOutcomes ?? outcomeKeys.filter((key) => key !== passEvent);
  const failureEvents = [...new Set([...opFailures, "unclean", "interrupted"])].filter(
    (key) => key !== passEvent,
  );
  const awaitingTransitions: Record<string, string> = {
    [passEvent]: "verified",
    ...Object.fromEntries(failureEvents.map((failKey): [string, string] => [failKey, "failed"])),
  };
  return spec(id, {
    isSealed: true,
    observes: ["program.started", passEvent, ...failureEvents],
    state: {},
    initial: "idle",
    successStates: ["verified"],
    states: {
      idle: { kind: "cold", on: { "program.started": "awaiting" } },
      awaiting: { kind: "hot", on: awaitingTransitions },
      verified: { kind: "cold" },
      failed: { kind: "cold" },
    },
  });
}

function examinerRoleFromBinding(wrapped: ExaminerBindingRole): ExaminerRole {
  const { capability, ...overrides } = wrapped;
  const { declaration } = capability;
  if (declaration.kind !== "pipe-tool" && declaration.kind !== "terminal") {
    throw new Error(`Examiner ${capability.id} requires a pipe-tool or terminal capability`);
  }
  const id = overrides.id ?? capability.id;
  const endpoint = withEndpointTemplateId(declaration.endpoint, id);
  const hasSynthesizedMonitor = overrides.monitor === undefined;
  const monitor =
    overrides.monitor ??
    buildSynthesizedExaminerMonitor(id, capability.operations, {
      ...(overrides.passOutcome !== undefined && { passOutcome: overrides.passOutcome }),
      ...(overrides.failOutcomes !== undefined && { failOutcomes: overrides.failOutcomes }),
    });
  return {
    id,
    sealedFields: overrides.sealedFields ?? [],
    sealedActions: overrides.sealedActions ?? [],
    monitor,
    ...(hasSynthesizedMonitor && { hasSynthesizedMonitor: true }),
    endpoint,
    operations: capability.operations,
    ...(capability.schemas !== undefined && { schemas: capability.schemas }),
    ...(overrides.routes !== undefined && { routes: overrides.routes }),
  };
}

function normalizeExaminerRole(input: ExaminerRoleInput): ExaminerRole {
  if (isRoleBinding(input)) {
    return examinerRoleFromBinding({ capability: input });
  }
  if ("capability" in input) {
    return examinerRoleFromBinding(input);
  }
  return input;
}

function validateServiceRoles(services: readonly ServiceRole[], worldId: string): ServiceCapability[] {
  return services.map((svc) => {
    const isValid =
      isNonEmptyString(svc.id) &&
      isNonEmptyString(svc.revision) &&
      isPositiveInt(svc.capacity) &&
      Number.isSafeInteger(svc.queue) &&
      svc.queue >= 0 &&
      svc.actions.length > 0 &&
      svc.actions.every(isNonEmptyString);
    if (!isValid) {
      throw new Error(`Invalid shared service role: ${svc.id}`);
    }
    return {
      id: svc.id,
      ...(svc.serviceId !== undefined && { serviceId: svc.serviceId }),
      ...(svc.namespace !== undefined && { namespace: svc.namespace }),
      ...(svc.snapshot !== undefined && { snapshot: svc.snapshot }),
      ...(svc.lease !== undefined && { lease: svc.lease }),
      kind: "service",
      mode: "shared-service",
      revision: svc.revision,
      capacity: svc.capacity,
      queue: svc.queue,
      actions: svc.actions,
      ...(svc.endpoint !== undefined && { endpoint: svc.endpoint }),
      dependsOn: svc.dependsOn ?? [worldId],
    };
  });
}

function validateBuilderRole(builder: BuilderRole, examiner: ExaminerRole): EndpointCapability {
  const { confinement } = builder.endpoint;
  if (
    !(
      isNonEmptyString(builder.id) &&
      confinement?.provider === "isolate" &&
      isNonEmptyString(confinement.profile) &&
      confinement.hasBrokerFd === true
    )
  ) {
    throw new Error(`Builder ${builder.id} requires isolate confinement with profile and hasBrokerFd: true`);
  }
  if (findSealedActionCollision(builder.endpoint.actions, examiner.sealedActions) !== undefined) {
    throw new Error(`Sealed examiner action forbidden for builder ${builder.id}`);
  }
  return {
    id: builder.id,
    kind: "pipe-tool",
    mode: builder.mode,
    endpoint: builder.endpoint,
    ...(builder.dependsOn !== undefined && { dependsOn: builder.dependsOn }),
  };
}

function validateExaminerCap(examiner: ExaminerRole): EndpointCapability | undefined {
  if (examiner.endpoint === undefined) {
    return undefined;
  }
  if (examiner.endpoint.confinement?.provider === "isolate") {
    throw new Error(`Examiner ${examiner.id} must remain outside K3 isolate confinement`);
  }
  return { id: examiner.id, kind: "pipe-tool", mode: "exclusive", endpoint: examiner.endpoint };
}

function mergeSingleRegistry(registry: SchemaRegistry, merged: Record<string, SchemaRegistry[string]>): void {
  for (const [key, entry] of Object.entries(registry)) {
    const existing = merged[key];
    if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(entry)) {
      throw new Error(`Conflicting environment schema definition: ${key}`);
    }
    merged[key] = entry;
  }
}

function collectEnvironmentSchemas(
  registries: readonly (SchemaRegistry | undefined)[],
): SchemaRegistry | undefined {
  const merged: Record<string, SchemaRegistry[string]> = {};
  for (const registry of registries) {
    if (registry !== undefined) {
      mergeSingleRegistry(registry, merged);
    }
  }
  if (Object.keys(merged).length === 0) {
    return undefined;
  }
  return merged;
}

function buildEnvironmentCluster(
  name: string,
  allCaps: readonly Capability[],
  options: { readonly wires?: EnvironmentConfig["wires"]; readonly budget: EnvironmentConfig["budget"] },
): { readonly sortedCaps: readonly Capability[]; readonly clusterSpec: ClusterSpec } {
  const seenIds = new Set<string>();
  for (const entry of allCaps) {
    if (seenIds.has(entry.id)) {
      throw new Error(`Duplicate environment capability: ${entry.id}`);
    }
    seenIds.add(entry.id);
  }
  const sortedCaps = allCaps.toSorted((left, right) => compareKey(left.id, right.id));
  const clusterSpec: ClusterSpec = {
    name,
    caps: sortedCaps.map((entry) => entry.id),
    wires: [...(options.wires ?? [])].toSorted((left, right) =>
      compareKey(`${left.from}:${left.to}:${left.port}`, `${right.from}:${right.to}:${right.port}`),
    ),
    budget: options.budget,
    drainOrder: computeDrainOrder(sortedCaps),
  };
  return { sortedCaps, clusterSpec };
}

export {
  buildEnvironmentCluster,
  collectEnvironmentSchemas,
  normalizeExaminerRole,
  normalizeServiceRole,
  validateBuilderRole,
  validateExaminerCap,
  validateServiceRoles,
};
