import type { Capability, EndpointCapability, Route } from "@seatd/program/program";
import { findSealedActionCollision } from "./boundary.ts";
import type {
  BuilderRole,
  EnvironmentConfig,
  EnvironmentDescriptor,
  ExaminerRole,
  ParticipantRole,
  Slot,
  Trial,
  WorldRole,
} from "./gym.types.ts";
import {
  normalizeBuilderRole,
  normalizeParticipantRole,
  normalizeWorldRole,
} from "./roles-binding.policy.ts";
import {
  buildEnvironmentCluster,
  collectEnvironmentSchemas,
  normalizeExaminerRole,
  normalizeServiceRole,
  validateBuilderRole,
  validateExaminerCap,
  validateServiceRoles,
} from "./roles-examiner-service.policy.ts";

function isPositive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isPresent(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function slotsFor(name: string, trialList: readonly Trial[], maxSteps: number, repeats = 1): Slot[] {
  const seen = new Set<string>();
  return trialList.flatMap(({ id, caseId, attempt, seed, worldVersion, evidenceVersion }) => {
    if (seen.has(id) || ![id, caseId, attempt, seed, worldVersion, evidenceVersion].every(isPresent)) {
      throw new Error(`Invalid or duplicate trial: ${id}`);
    }
    seen.add(id);
    return Array.from({ length: repeats }, (_, slot) => {
      let key = id;
      if (repeats !== 1) {
        key = `${id}.${slot}`;
      }
      const subject = JSON.stringify({
        batch: name,
        id: key,
        caseId,
        attempt,
        seed,
        worldVersion,
        evidenceVersion,
        maxSteps,
        ...(repeats > 1 && { groupId: id, slot, policySeed: JSON.stringify(["slot.v1", seed, id, slot]) }),
      });
      return { id: key, subject };
    });
  });
}

function validateWorldConfinement(world: WorldRole): void {
  if (world.mode === "partitioned" && world.endpoint.template.workspace !== "isolated") {
    throw new Error(`Partitioned world ${world.id} requires workspace "isolated"`);
  }
  const { confinement } = world.endpoint;
  if (
    confinement !== undefined &&
    confinement.provider === "isolate" &&
    (!isPresent(confinement.profile) || confinement.hasBrokerFd !== true)
  ) {
    throw new Error(`World ${world.id} isolate confinement requires profile and hasBrokerFd: true`);
  }
}

function validateWorldRole(world: WorldRole): EndpointCapability {
  if (!isPresent(world.id)) {
    throw new Error("World role requires a non-empty id");
  }
  if (world.mode !== "exclusive" && world.mode !== "partitioned") {
    throw new Error(`World ${world.id} must use exclusive or partitioned binding mode`);
  }
  validateWorldConfinement(world);
  const resetAction = world.resetAction ?? "reset";
  const episodeAction = world.episodeAction ?? "episode";
  const { actions, cleanupMs } = world.endpoint;
  if (!(actions.includes(resetAction) || actions.includes(episodeAction))) {
    throw new Error(
      `World ${world.id} must declare reset action "${resetAction}" or episode action "${episodeAction}" in endpoint.actions`,
    );
  }
  if (world.stepAction !== undefined && !actions.includes(world.stepAction)) {
    throw new Error(`World ${world.id} step action "${world.stepAction}" is not in endpoint.actions`);
  }
  if (!isPositive(cleanupMs)) {
    throw new Error(`World ${world.id} must declare positive cleanupMs`);
  }
  if (world.cleanupAction !== undefined && !actions.includes(world.cleanupAction)) {
    throw new Error(`World ${world.id} cleanup action "${world.cleanupAction}" is not in endpoint.actions`);
  }
  return { id: world.id, kind: world.kind, mode: world.mode, endpoint: world.endpoint };
}

function validateExaminerRole(examiner: ExaminerRole): readonly Route[] {
  if (!isPresent(examiner.id)) {
    throw new Error("Examiner role requires a non-empty id");
  }
  if (examiner.monitor.isSealed !== true) {
    throw new Error(`Examiner ${examiner.id} monitor must set isSealed: true`);
  }
  const states = Object.values(examiner.monitor.states);
  if (!states.some((entry) => entry.kind === "hot")) {
    throw new Error(`Examiner ${examiner.id} monitor must contain at least one hot state`);
  }
  if (!examiner.monitor.successStates || examiner.monitor.successStates.length === 0) {
    throw new Error(`Examiner ${examiner.id} monitor must declare successStates`);
  }
  const routes: Route[] = [...(examiner.routes ?? [])];
  for (const action of examiner.sealedActions) {
    if (!isPresent(action)) {
      throw new Error(`Examiner ${examiner.id} sealed action must be non-empty`);
    }
    const existing = routes.find((route) => route.action === action);
    if (existing !== undefined && existing.forbid !== true) {
      throw new Error(`Examiner ${examiner.id} sealed action "${action}" cannot use a non-forbid route`);
    }
    if (existing === undefined) {
      routes.push({ action, forbid: true });
    }
  }
  return routes;
}

function assertParticipantNotSealed(participant: ParticipantRole, examiner: ExaminerRole): void {
  const sealedFields = new Set(examiner.sealedFields);
  const policyVisible = [
    ...(participant.policy?.visible ?? []),
    ...(participant.policies?.flatMap((entry) => entry.visible) ?? []),
  ];
  const mappedReads = Object.values(participant.inputReads ?? {});
  for (const field of [...(participant.reads ?? []), ...policyVisible, ...mappedReads]) {
    if (sealedFields.has(field)) {
      throw new Error(`Sealed examiner field forbidden for participant ${participant.id}: ${field}`);
    }
  }
  const forbiddenAction = findSealedActionCollision(
    participant.endpoint?.actions ?? [],
    examiner.sealedActions,
  );
  if (forbiddenAction !== undefined) {
    throw new Error(`Sealed examiner action forbidden for participant ${participant.id}: ${forbiddenAction}`);
  }
}

function validateParticipantRole(
  participant: ParticipantRole,
  examiner: ExaminerRole,
  options: { readonly worldId: string },
): EndpointCapability | undefined {
  if (!isPresent(participant.id)) {
    throw new Error("Participant role requires a non-empty id");
  }
  if (participant.policy !== undefined && participant.policies !== undefined) {
    throw new Error(`Participant ${participant.id} must declare either policy or policies, not both`);
  }
  assertParticipantNotSealed(participant, examiner);
  if (participant.kind === "policy") {
    return undefined;
  }
  if (!participant.endpoint) {
    throw new Error(`Participant ${participant.id} with kind ${participant.kind} requires an endpoint`);
  }
  let defaultMode: "exclusive" | "partitioned" = "partitioned";
  if (participant.kind !== "pipe-agent" && participant.endpoint.template.workspace !== "isolated") {
    defaultMode = "exclusive";
  }
  return {
    id: participant.id,
    kind: participant.kind,
    mode: participant.mode ?? defaultMode,
    endpoint: participant.endpoint,
    dependsOn: [options.worldId],
  };
}

/** Declare a four-role separated Gym environment (participant, world, shared services, sealed examiner). */
function environment(name: string, config: EnvironmentConfig): EnvironmentDescriptor {
  if (!(isPresent(name) && isPositive(config.budget.maxActions) && isPositive(config.budget.timeoutMs))) {
    throw new Error("Environment requires a non-empty name and positive budget");
  }
  const world = normalizeWorldRole(config.world);
  const participant = normalizeParticipantRole(config.participant);
  const examiner = normalizeExaminerRole(config.examiner);
  const services = (config.services ?? []).map(normalizeServiceRole);
  let builder: BuilderRole | undefined;
  if (config.builder !== undefined) {
    builder = normalizeBuilderRole(config.builder);
  }
  const allCaps: Capability[] = [validateWorldRole(world)];
  const routes = validateExaminerRole(examiner);
  const participantCap = validateParticipantRole(participant, examiner, { worldId: world.id });
  if (participantCap !== undefined) {
    allCaps.push(participantCap);
  }
  if (builder !== undefined) {
    allCaps.push(validateBuilderRole(builder, examiner));
  }
  const examinerCap = validateExaminerCap(examiner);
  if (examinerCap !== undefined) {
    allCaps.push(examinerCap);
  }
  allCaps.push(...validateServiceRoles(services, world.id), ...(config.streams ?? []));
  const { sortedCaps, clusterSpec } = buildEnvironmentCluster(name, allCaps, {
    wires: config.wires,
    budget: config.budget,
  });
  const schemas = collectEnvironmentSchemas([
    world.schemas,
    participant.schemas,
    builder?.schemas,
    examiner.schemas,
    ...services.map((svc) => svc.schemas),
  ]);
  return {
    name,
    participant,
    world,
    ...(builder !== undefined && { builder }),
    services,
    examiner,
    caps: sortedCaps,
    cluster: clusterSpec,
    routes,
    specs: [examiner.monitor],
    ...(schemas !== undefined && { schemas }),
  };
}

export { environment, isPositive, isPresent, slotsFor, validateExaminerRole, validateWorldRole };
