import { expr } from "@seatd/program/expr";
import type { Controller, Exit, Expr, Policy, Shape } from "@seatd/program/program";
import type { LessonConfig, ParticipantMoveMap } from "./gym.types.ts";
import { wireAgentParticipant } from "./lesson-agent.policy.ts";
import { participantDeclaredPolicies, resolveMoveMap } from "./lesson-moves.policy.ts";
import {
  type AutoParticipantContext,
  type AutoParticipantWiring,
  buildContextAutoInitial,
  buildContextAutoReducers,
  collectMappedDefaults,
  RESERVED_HARNESS_STATE_KEYS,
} from "./lesson-state.policy.ts";

function buildPolicyChoiceController(
  policy: Policy,
  when: string,
  options: {
    readonly moveMap: ParticipantMoveMap;
    readonly defaultMove?: string;
    readonly ctx: AutoParticipantContext;
  },
): Controller {
  const menuPort = `${policy.rule}.menu`;
  const menuOptions: Record<string, Exit> = {};
  const readKeys = new Set<string>(policy.visible);
  for (const [optionName, overrides] of Object.entries(options.moveMap)) {
    const optionReads: Record<string, string> = {};
    for (const [param, stateKey] of Object.entries(options.ctx.baseStepReads)) {
      if (!Object.hasOwn(overrides, param)) {
        optionReads[param] = stateKey;
        readKeys.add(stateKey);
      }
    }
    const payload: Record<string, Expr> = Object.fromEntries(
      Object.entries(overrides).map(([param, fieldValue]): [string, Expr] => [param, expr.lit(fieldValue)]),
    );
    menuOptions[optionName] = {
      kind: "request",
      action: options.ctx.stepAction,
      ...(options.ctx.stepCap !== undefined && { cap: options.ctx.stepCap }),
      reads: optionReads,
      ...(Object.keys(payload).length > 0 && { payload }),
    };
  }
  return {
    id: policy.rule,
    when,
    ...(readKeys.size > 0 && { reads: [...readKeys] }),
    chooses: [menuPort],
    requests: [options.ctx.stepAction],
    intent: {
      kind: "choose",
      port: menuPort,
      context: [...policy.visible],
      options: menuOptions,
      ...(options.defaultMove !== undefined && { defaultOption: options.defaultMove }),
    },
  };
}

function buildPolicyTurnControllers(
  participantId: string,
  options: {
    readonly unwiredPolicies: readonly Policy[];
    readonly unhandledTurns: readonly string[];
    readonly firstPolicy: Policy;
    readonly moveMap: ParticipantMoveMap;
    readonly defaultMove?: string;
    readonly ctx: AutoParticipantContext;
  },
): { readonly autoRules: readonly Controller[]; readonly extraEmits: Readonly<Record<string, Shape>> } {
  const choiceOptions = {
    moveMap: options.moveMap,
    ...(options.defaultMove !== undefined && { defaultMove: options.defaultMove }),
    ctx: options.ctx,
  };
  if (options.unwiredPolicies.length === 1 && options.unhandledTurns.length > 1) {
    const turnPort = `${participantId}.turn`;
    const turnEmits = options.unhandledTurns.map(
      (when): Controller => ({
        id: `turn.${when}`,
        when,
        emits: [turnPort],
        intent: { kind: "emit", port: turnPort },
      }),
    );
    return {
      autoRules: [...turnEmits, buildPolicyChoiceController(options.firstPolicy, turnPort, choiceOptions)],
      extraEmits: { [turnPort]: {} },
    };
  }
  const autoRules = options.unhandledTurns.map((when, idx) =>
    buildPolicyChoiceController(options.unwiredPolicies[idx] ?? options.firstPolicy, when, choiceOptions),
  );
  return { autoRules, extraEmits: {} };
}

function wirePolicyParticipant(
  config: LessonConfig,
  ctx: AutoParticipantContext,
  options: { readonly unwiredPolicies: readonly Policy[]; readonly unhandledTurns: readonly string[] },
): AutoParticipantWiring {
  const { participant } = config.environment;
  const [firstPolicy] = options.unwiredPolicies;
  if (firstPolicy === undefined) {
    throw new Error("Expected at least one unwired policy");
  }
  const moveMap = resolveMoveMap(config, ctx, { ruleLabel: firstPolicy.rule });
  const defaultMove = config.defaultMove ?? participant.defaultMove;
  const overriddenKeys = new Set(Object.values(moveMap).flatMap((fields) => Object.keys(fields)));
  const remainingStepInput = Object.fromEntries(
    Object.entries(ctx.stepInput).filter(([key]) => !overriddenKeys.has(key)),
  );
  const { autoRules, extraEmits } = buildPolicyTurnControllers(participant.id, {
    unwiredPolicies: options.unwiredPolicies,
    unhandledTurns: options.unhandledTurns,
    firstPolicy,
    moveMap,
    ...(defaultMove !== undefined && { defaultMove }),
    ctx,
  });
  const remainingStepReadKeys = Object.entries(ctx.baseStepReads)
    .filter(([param]) => !overriddenKeys.has(param))
    .map(([, stateKey]) => stateKey);
  const declaredPolicies = participantDeclaredPolicies(participant);
  const visibleKeys = declaredPolicies.flatMap((pol) => pol.visible);
  const turnNeededKeys = new Set([
    ...remainingStepReadKeys,
    ...visibleKeys,
    ...Object.values(ctx.gradingReads),
  ]);
  const autoInitial = buildContextAutoInitial(ctx, turnNeededKeys);
  collectMappedDefaults(remainingStepInput, ctx.baseStepReads, {
    target: autoInitial,
    sealedFields: ctx.sealedFields,
  });
  for (const visKey of visibleKeys) {
    if (!(RESERVED_HARNESS_STATE_KEYS.has(visKey) || Object.hasOwn(autoInitial, visKey))) {
      autoInitial[visKey] = "";
    }
  }
  const manualEvents = new Set((config.participantRules ?? []).map((rule) => rule.when));
  return {
    handledTurnEvents: new Set([...manualEvents, ...options.unhandledTurns]),
    participantRules: autoRules,
    failureEvents: [],
    extraEffects: {},
    extraEmits,
    autoReducers: buildContextAutoReducers(ctx, { turnNeededKeys }),
    autoInitial,
    extraLimit: 0,
    stepReads: ctx.baseStepReads,
  };
}

function resolveAutoParticipantWiring(
  config: LessonConfig,
  ctx: AutoParticipantContext,
): AutoParticipantWiring {
  const manualRules = config.participantRules ?? [];
  const manualEvents = new Set(manualRules.map((rule) => rule.when));
  const manualIds = new Set(manualRules.map((rule) => rule.id));
  const unhandledTurns = [ctx.readyOutcome, ctx.advancedOutcome].filter((ev) => !manualEvents.has(ev));
  const { participant } = config.environment;
  if (participant.kind !== "policy" && participant.operations !== undefined && unhandledTurns.length > 0) {
    return wireAgentParticipant(config, ctx, { unhandledTurns });
  }
  const unwiredPolicies = participantDeclaredPolicies(participant).filter((pol) => !manualIds.has(pol.rule));
  if (unwiredPolicies.length > 0 && unhandledTurns.length > 0) {
    return wirePolicyParticipant(config, ctx, { unwiredPolicies, unhandledTurns });
  }
  const turnNeededKeys = new Set([...Object.values(ctx.baseStepReads), ...Object.values(ctx.gradingReads)]);
  const autoInitial = buildContextAutoInitial(ctx, turnNeededKeys);
  collectMappedDefaults(ctx.stepInput, ctx.baseStepReads, {
    target: autoInitial,
    sealedFields: ctx.sealedFields,
  });
  return {
    handledTurnEvents: manualEvents,
    participantRules: [],
    failureEvents: [],
    extraEffects: {},
    extraEmits: {},
    autoReducers: buildContextAutoReducers(ctx, { turnNeededKeys }),
    autoInitial,
    extraLimit: 0,
    stepReads: ctx.baseStepReads,
  };
}

export { resolveAutoParticipantWiring };
