import type { Controller, Operations, Shape } from "@seatd/program/program";
import type { LessonConfig, ParticipantRole } from "./gym.types.ts";
import {
  type AutoParticipantContext,
  type AutoParticipantWiring,
  buildAutoPatchForShape,
  buildContextAutoInitial,
  buildContextAutoReducers,
  collectMappedDefaults,
  collectShapeDefaults,
  RESERVED_HARNESS_STATE_KEYS,
} from "./lesson-state.policy.ts";
import { isPresent } from "./roles.ts";

type RoleOperation = Operations[string];

const AGENT_CONTROL_ACTIONS: ReadonlySet<string> = new Set<string>(["steer", "cancelTurn"]);
const PREFERRED_AGENT_ACTIONS: readonly string[] = ["act", "step", "prompt"];

function selectParticipantAction(
  participant: ParticipantRole,
  operations: Operations,
): { readonly bareAction: string; readonly operation: RoleOperation } {
  if (participant.action !== undefined) {
    const chosen = operations[participant.action];
    if (!isPresent(participant.action) || chosen === undefined) {
      throw new Error(`Participant ${participant.id} does not declare action "${participant.action}"`);
    }
    return { bareAction: participant.action, operation: chosen };
  }
  const candidates = Object.keys(operations).filter((name) => !AGENT_CONTROL_ACTIONS.has(name));
  const preferred = PREFERRED_AGENT_ACTIONS.find((name) => candidates.includes(name));
  const bareAction = preferred ?? candidates[0] ?? "";
  const operation = operations[bareAction];
  if (!isPresent(bareAction) || operation === undefined) {
    throw new Error(`Participant ${participant.id} requires at least one turn action`);
  }
  return { bareAction, operation };
}

function resolveStepReadsWithAgentAlias(
  config: LessonConfig,
  ctx: AutoParticipantContext,
  options: { readonly agentSuccessShape: Shape },
): Readonly<Record<string, string>> {
  const { agentSuccessShape } = options;
  const customStepKeys = Object.keys(ctx.stepInput).filter((key) => !RESERVED_HARNESS_STATE_KEYS.has(key));
  const unmapped = customStepKeys.filter(
    (key) =>
      config.schema?.stepReads?.[key] === undefined &&
      !Object.hasOwn(config.initial ?? {}, key) &&
      !Object.hasOwn(ctx.readyShape, key) &&
      !Object.hasOwn(ctx.advancedShape, key) &&
      !Object.hasOwn(agentSuccessShape, key),
  );
  const agentOutKeys = Object.keys(agentSuccessShape).filter(
    (key) => !(RESERVED_HARNESS_STATE_KEYS.has(key) || ctx.sealedFields.has(key)),
  );
  if (unmapped.length === 1 && agentOutKeys.length === 1) {
    const [stepParam] = unmapped;
    const [agentField] = agentOutKeys;
    if (
      stepParam !== undefined &&
      agentField !== undefined &&
      JSON.stringify(ctx.stepInput[stepParam]) === JSON.stringify(agentSuccessShape[agentField])
    ) {
      return { ...ctx.baseStepReads, [stepParam]: agentField };
    }
  }
  return ctx.baseStepReads;
}

function buildAgentReads(
  participant: ParticipantRole,
  operation: RoleOperation,
  options: { readonly sealedFields: ReadonlySet<string> },
): Record<string, string> {
  const agentReads: Record<string, string> = {};
  for (const param of Object.keys(operation.input)) {
    const stateKey = participant.inputReads?.[param] ?? param;
    if (options.sealedFields.has(stateKey)) {
      throw new Error(`Sealed examiner field forbidden for participant ${participant.id}: ${stateKey}`);
    }
    agentReads[param] = stateKey;
  }
  return agentReads;
}

function buildAgentControllers(
  ctx: AutoParticipantContext,
  manualEvents: ReadonlySet<string>,
  options: {
    readonly participantId: string;
    readonly agentActionKey: string;
    readonly agentReads: Readonly<Record<string, string>>;
    readonly successOutcome: string;
    readonly activeFailEvents: readonly string[];
    readonly stepReads: Readonly<Record<string, string>>;
    readonly unhandledTurns: readonly string[];
  },
): readonly Controller[] {
  const agentReadKeys = [...new Set(Object.values(options.agentReads))];
  const stepReadKeys = [...new Set(Object.values(options.stepReads))];
  const rules: Controller[] = options.unhandledTurns.map(
    (when): Controller => ({
      id: `participant.${when}`,
      when,
      ...(agentReadKeys.length > 0 && { reads: agentReadKeys }),
      requests: [options.agentActionKey],
      intent: {
        kind: "request",
        action: options.agentActionKey,
        cap: options.participantId,
        reads: options.agentReads,
      },
    }),
  );
  if (!manualEvents.has(options.successOutcome)) {
    rules.push({
      id: `act.${options.successOutcome}`,
      when: options.successOutcome,
      ...(stepReadKeys.length > 0 && { reads: stepReadKeys }),
      requests: [ctx.stepAction],
      intent: {
        kind: "request",
        action: ctx.stepAction,
        ...(ctx.stepCap !== undefined && { cap: ctx.stepCap }),
        reads: options.stepReads,
      },
    });
  }
  for (const failEvent of options.activeFailEvents) {
    rules.push({
      id: `fail.${failEvent}`,
      when: failEvent,
      intent: { kind: "stop", disposition: "failure" },
    });
  }
  return rules;
}

function buildAgentStateAndReducers(
  ctx: AutoParticipantContext,
  operation: RoleOperation,
  options: {
    readonly successOutcome: string;
    readonly agentSuccessShape: Shape;
    readonly agentReads: Readonly<Record<string, string>>;
    readonly stepReads: Readonly<Record<string, string>>;
  },
): Pick<AutoParticipantWiring, "autoInitial" | "autoReducers"> {
  const stepReadKeys = new Set(Object.values(options.stepReads));
  const turnNeededKeys = new Set([
    ...stepReadKeys,
    ...Object.values(options.agentReads),
    ...Object.values(ctx.gradingReads),
  ]);
  const autoInitial = buildContextAutoInitial(ctx, turnNeededKeys);
  collectShapeDefaults(options.agentSuccessShape, autoInitial, {
    sealedFields: ctx.sealedFields,
    neededKeys: stepReadKeys,
  });
  collectMappedDefaults(operation.input, options.agentReads, {
    target: autoInitial,
    sealedFields: ctx.sealedFields,
  });
  collectMappedDefaults(ctx.stepInput, options.stepReads, {
    target: autoInitial,
    sealedFields: ctx.sealedFields,
  });
  const agentReducer = buildAutoPatchForShape(`auto.${options.successOutcome}`, options.successOutcome, {
    shape: options.agentSuccessShape,
    sealedFields: ctx.sealedFields,
    neededKeys: stepReadKeys,
  });
  return {
    autoInitial,
    autoReducers: buildContextAutoReducers(ctx, { turnNeededKeys, extraEntries: [agentReducer] }),
  };
}

function wireAgentParticipant(
  config: LessonConfig,
  ctx: AutoParticipantContext,
  options: { readonly unhandledTurns: readonly string[] },
): AutoParticipantWiring {
  const { participant } = config.environment;
  const { bareAction, operation } = selectParticipantAction(participant, participant.operations ?? {});
  const agentActionKey = `${participant.id}.${bareAction}`;
  const endpointPair = participant.endpoint?.outcomes?.[bareAction];
  const outcomeKeys = Object.keys(operation.outcomes);
  const successOutcome = endpointPair?.success ?? operation.success ?? outcomeKeys[0] ?? "";
  if (!(isPresent(successOutcome) && Object.hasOwn(operation.outcomes, successOutcome))) {
    throw new Error(`Participant ${agentActionKey} requires a success outcome`);
  }
  const agentSuccessShape = operation.outcomes[successOutcome] ?? {};
  const agentReads = buildAgentReads(participant, operation, { sealedFields: ctx.sealedFields });
  const stepReads = resolveStepReadsWithAgentAlias(config, ctx, { agentSuccessShape });
  const manualEvents = new Set((config.participantRules ?? []).map((rule) => rule.when));
  const activeFailEvents = outcomeKeys.filter((key) => key !== successOutcome && !manualEvents.has(key));
  const { autoInitial, autoReducers } = buildAgentStateAndReducers(ctx, operation, {
    successOutcome,
    agentSuccessShape,
    agentReads,
    stepReads,
  });
  return {
    handledTurnEvents: new Set([...manualEvents, ...options.unhandledTurns]),
    participantRules: buildAgentControllers(ctx, manualEvents, {
      participantId: participant.id,
      agentActionKey,
      agentReads,
      successOutcome,
      activeFailEvents,
      stepReads,
      unhandledTurns: options.unhandledTurns,
    }),
    failureEvents: activeFailEvents,
    extraEffects: {
      [agentActionKey]: {
        cap: participant.id,
        input: operation.input,
        outcomes: operation.outcomes,
        ...(operation.retry !== undefined && { retry: operation.retry }),
      },
    },
    extraEmits: {},
    autoReducers,
    autoInitial,
    extraLimit: ctx.maxSteps,
    stepReads,
  };
}

export { wireAgentParticipant };
