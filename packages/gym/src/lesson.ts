import { type CheckObjective, program, type Source, spec } from "@seatd/program/program";
import { assertParticipantBoundary, assertParticipantReducersBoundary } from "./boundary.ts";
import type { LessonConfig, LessonPlan } from "./gym.types.ts";
import { buildLessonBody } from "./lesson-body.policy.ts";
import {
  assertNoHarnessEventOverrides,
  fenceParticipantStepRules,
  mergeLessonReducers,
} from "./lesson-grading.policy.ts";
import { activeRoutesFor, withLessonMonitorEvents, withRefusalMonitor } from "./lesson-monitors.policy.ts";
import { type LessonBody, refused } from "./lesson-native.policy.ts";
import {
  assertLessonViewPurpose,
  isWorldOnlyEffects,
  participantPolicyFields,
  resolveWorldLessonActions,
} from "./lesson-schema.policy.ts";
import { isPresent } from "./roles.ts";

function lessonSource(name: string, config: LessonConfig, body: LessonBody): Source {
  const { grading } = body;
  const { environment: env, participantRules = [], participantReducers = [] } = config;
  const reservedList = [
    "program.started",
    body.closedOutcome,
    ...body.failureEvents,
    ...grading.reservedEvents,
  ];
  if (body.isFenced) {
    reservedList.push(refused);
  }
  assertNoHarnessEventOverrides(participantRules, new Set(reservedList));
  const allParticipantRules = [...body.autoParticipantRules, ...participantRules];
  assertParticipantBoundary(allParticipantRules, {
    proofEvent: body.proof,
    sealedFields: env.examiner.sealedFields,
    sealedActions: [...env.examiner.sealedActions, ...grading.sealedActions],
  });
  assertParticipantReducersBoundary(participantReducers, {
    sealedFields: env.examiner.sealedFields,
    reservedStateKeys: Object.keys(body.initial),
  });
  let specs = env.specs.map((entry) =>
    withLessonMonitorEvents(entry, {
      failureEvents: body.failureEvents,
      proofEvent: body.proof,
      ...(env.examiner.hasSynthesizedMonitor === true && { hasSynthesizedMonitor: true }),
    }),
  );
  if (config.mode !== "native" && body.isFenced) {
    specs = specs.map((entry) => withRefusalMonitor(entry, refused));
  }
  const fencedRules = fenceParticipantStepRules(allParticipantRules, {
    mode: config.mode,
    isFenced: body.isFenced,
    turnEvents: new Set([body.readyOutcome, body.advancedOutcome]),
    refusedPort: refused,
  });
  const combinedReducers = mergeLessonReducers(
    mergeLessonReducers(body.reducers, body.autoReducers),
    participantReducers,
  );
  return program({
    name,
    clusters: [env.cluster],
    specs,
    ...(env.schemas !== undefined && { schemas: env.schemas }),
    ...(Object.keys(body.emits).length > 0 && { emits: body.emits }),
    initial: { ...body.autoInitial, ...config.initial, ...body.initial },
    reducers: combinedReducers,
    rules: [...body.baseRules, ...fencedRules],
  });
}

/** Compose a multi-role Gym lesson lowering directly to a unified ProgramPlan Source + CheckObjective. */
function lesson(name: string, config: LessonConfig): LessonPlan {
  if (!isPresent(name)) {
    throw new Error("Lesson requires a non-empty name");
  }
  const { environment: env, trials: trialPlan, mode } = config;
  assertLessonViewPurpose(mode, config.views);
  const resetSpec = resolveWorldLessonActions(env.world, env.caps);
  const body = buildLessonBody(config, resetSpec);
  const activeRoutes = activeRoutesFor(body.effects, env.routes);
  const contract = spec({
    scope: name,
    limit: body.limit,
    proof: body.proof,
    effects: body.effects,
    ...(env.schemas !== undefined && { schemas: env.schemas }),
    ...(Object.keys(body.emits).length > 0 && { emits: body.emits }),
  });
  const source = lessonSource(name, config, body);
  const allParticipantRules = [...body.autoParticipantRules, ...(config.participantRules ?? [])];
  const isWorldOnly = isWorldOnlyEffects(env.world.id, env.world.endpoint.actions, {
    effects: body.effects,
    ...(resetSpec.duties !== undefined && { duties: resetSpec.duties }),
    activeRoutes,
    ...(allParticipantRules.length > 0 && { participantRules: allParticipantRules }),
    participant: env.participant,
    hasActionCollision: body.hasActionCollision,
  });
  const objective: CheckObjective = {
    action: body.action,
    timeoutMs: trialPlan.timeoutMs,
    ...(isWorldOnly && { endpoint: env.world.endpoint }),
    caps: env.caps,
    clusters: [env.cluster],
    ...(source.specs && { specs: source.specs }),
    ...(resetSpec.duties !== undefined && { duties: resetSpec.duties }),
    ...(activeRoutes.length > 0 && { routes: activeRoutes }),
    ...participantPolicyFields(env.participant),
    contract,
  };
  return {
    mode,
    environment: env,
    source,
    objective,
    batch: {
      ...trialPlan.batch,
      maxActions: trialPlan.batch.slots.length * (body.limit + (resetSpec.duties?.length ?? 0)),
    },
    ...(config.capture !== undefined && { capture: config.capture }),
    labels: config.labels ?? [],
    views: config.views ?? [],
  };
}

export { lesson };
