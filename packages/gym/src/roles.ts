import { computeDrainOrder } from "@seatd/program/cluster";
import { compareKey } from "@seatd/program/field-schema";
import type {
  Capability,
  ClusterSpec,
  EndpointCapability,
  Route,
  ServiceCapability,
} from "@seatd/program/program";
import { findSealedActionCollision } from "./boundary.ts";
import type {
  BuilderRole,
  EnvironmentConfig,
  EnvironmentDescriptor,
  ExaminerRole,
  ParticipantRole,
  ServiceRole,
  Slot,
  Trial,
  WorldRole,
} from "./gym.types.ts";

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

function validateParticipantRole(
  participant: ParticipantRole,
  examiner: ExaminerRole,
  worldId: string,
): EndpointCapability | undefined {
  if (!isPresent(participant.id)) {
    throw new Error("Participant role requires a non-empty id");
  }
  if (participant.policy !== undefined && participant.policies !== undefined) {
    throw new Error(`Participant ${participant.id} must declare either policy or policies, not both`);
  }
  const sealedFields = new Set(examiner.sealedFields);
  const policyVisible = [
    ...(participant.policy?.visible ?? []),
    ...(participant.policies?.flatMap((entry) => entry.visible) ?? []),
  ];
  for (const field of [...(participant.reads ?? []), ...policyVisible]) {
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
  if (participant.kind !== "pipe-agent") {
    return undefined;
  }
  if (!participant.endpoint) {
    throw new Error(`Participant ${participant.id} with kind pipe-agent requires an endpoint`);
  }
  return {
    id: participant.id,
    kind: "pipe-agent",
    mode: "partitioned",
    endpoint: participant.endpoint,
    dependsOn: [worldId],
  };
}

function validateServiceRoles(services: readonly ServiceRole[], worldId: string): ServiceCapability[] {
  return services.map((svc) => {
    const isValid =
      isPresent(svc.id) &&
      isPresent(svc.revision) &&
      isPositive(svc.capacity) &&
      Number.isSafeInteger(svc.queue) &&
      svc.queue >= 0 &&
      svc.actions.length > 0 &&
      svc.actions.every(isPresent);
    if (!isValid) {
      throw new Error(`Invalid shared service role: ${svc.id}`);
    }
    return {
      id: svc.id,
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
      isPresent(builder.id) &&
      confinement?.provider === "isolate" &&
      isPresent(confinement.profile) &&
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

/** Declare a four-role separated Gym environment (participant, world, shared services, sealed examiner). */
function environment(name: string, config: EnvironmentConfig): EnvironmentDescriptor {
  if (!(isPresent(name) && isPositive(config.budget.maxActions) && isPositive(config.budget.timeoutMs))) {
    throw new Error("Environment requires a non-empty name and positive budget");
  }
  const allCaps: Capability[] = [validateWorldRole(config.world)];
  const routes = validateExaminerRole(config.examiner);
  const participantCap = validateParticipantRole(config.participant, config.examiner, config.world.id);
  if (participantCap !== undefined) {
    allCaps.push(participantCap);
  }
  if (config.builder !== undefined) {
    allCaps.push(validateBuilderRole(config.builder, config.examiner));
  }
  const examinerCap = validateExaminerCap(config.examiner);
  if (examinerCap !== undefined) {
    allCaps.push(examinerCap);
  }
  allCaps.push(...validateServiceRoles(config.services, config.world.id), ...(config.streams ?? []));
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
    wires: [...(config.wires ?? [])].toSorted((left, right) =>
      compareKey(`${left.from}:${left.to}:${left.port}`, `${right.from}:${right.to}:${right.port}`),
    ),
    budget: config.budget,
    drainOrder: computeDrainOrder(sortedCaps),
  };
  return {
    name,
    participant: config.participant,
    world: config.world,
    ...(config.builder !== undefined && { builder: config.builder }),
    services: config.services,
    examiner: config.examiner,
    caps: sortedCaps,
    cluster: clusterSpec,
    routes,
    specs: [config.examiner.monitor],
  };
}

export { environment, isPositive, isPresent, slotsFor, validateExaminerRole, validateWorldRole };
