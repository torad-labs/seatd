import { expr } from "@seatd/program/expr";
import type {
  Capability,
  CheckObjective,
  CleanupIntent,
  Controller,
  Effect,
  Exit,
  Policy,
  Route,
} from "@seatd/program/program";
import type { ParticipantRole } from "./gym.types.ts";

interface StepControllerOptions {
  readonly stepAction: string;
  readonly stepCap?: string;
  readonly stepReads: Readonly<Record<string, string>>;
  readonly closeExit: Exit;
  readonly isFenced?: boolean;
  readonly isClose?: boolean;
  readonly refusedPort: string;
}

function buildInteractiveStepController(when: string, options: StepControllerOptions): Controller {
  const isClose = options.isClose ?? when === "closed";
  let intent: Exit = options.closeExit;
  if (!isClose) {
    intent = {
      kind: "request",
      action: options.stepAction,
      ...(options.stepCap !== undefined && { cap: options.stepCap }),
      reads: options.stepReads,
    };
  }
  let readKeys: string[] = [];
  if (intent.kind === "request") {
    readKeys = Object.values(intent.reads);
  }
  if (options.isFenced === false) {
    return {
      id: `act.${when}`,
      when,
      ...(readKeys.length > 0 && { reads: [...new Set(readKeys)] }),
      ...(intent.kind === "request" && { requests: [intent.action] }),
      intent,
    };
  }
  return {
    id: `act.${when}`,
    when,
    ...(readKeys.length > 0 && { reads: [...new Set(["validObservation", ...readKeys])] }),
    ...(intent.kind === "request" && { requests: [intent.action] }),
    emits: [options.refusedPort],
    intent: {
      kind: "match",
      branches: [
        { guard: expr.state("validObservation"), intent },
        { intent: { kind: "emit", port: options.refusedPort } },
      ],
    },
  };
}

function capActionsOf(cap: Capability): readonly string[] {
  if (cap.kind === "service") {
    return cap.actions;
  }
  if (cap.kind === "daemon-stream") {
    return [];
  }
  return cap.endpoint.actions;
}

function hasOtherCapWithAction(
  worldId: string,
  bareAction: string,
  options?: { readonly allCaps?: readonly Capability[] },
): boolean {
  return (options?.allCaps ?? []).some((cap) => cap.id !== worldId && capActionsOf(cap).includes(bareAction));
}

function hasExternalPolicyCapabilityRunner(worldId: string, policies: readonly Policy[]): boolean {
  for (const entry of policies) {
    if (entry.runner?.kind === "capability" && entry.runner.cap !== worldId) {
      return true;
    }
    for (const ov of entry.overrides ?? []) {
      if (ov.runner?.kind === "capability" && ov.runner.cap !== worldId) {
        return true;
      }
    }
  }
  return false;
}

function collectParticipantPolicies(participant: ParticipantRole | undefined): readonly Policy[] {
  const list: Policy[] = [];
  if (participant?.policy !== undefined) {
    list.push(participant.policy);
  }
  if (participant?.policies !== undefined) {
    list.push(...participant.policies);
  }
  return list;
}

function areEffectsAndRequestsWorldOnly(
  worldId: string,
  worldActionSet: ReadonlySet<string>,
  options: {
    readonly effects: Readonly<Record<string, Effect>>;
    readonly participantRules?: readonly Controller[];
    readonly usedActions: Set<string>;
  },
): boolean {
  for (const [actionName, effect] of Object.entries(options.effects)) {
    if ((effect.cap !== undefined && effect.cap !== worldId) || !worldActionSet.has(actionName)) {
      return false;
    }
    options.usedActions.add(actionName);
  }
  const requestedActions = (options.participantRules ?? []).flatMap((rule) => rule.requests ?? []);
  for (const action of requestedActions) {
    if (!worldActionSet.has(action)) {
      return false;
    }
    options.usedActions.add(action);
  }
  return true;
}

function isWorldOnlyEffects(
  worldId: string,
  worldActions: readonly string[],
  options: {
    readonly effects: Readonly<Record<string, Effect>>;
    readonly duties?: CheckObjective["duties"];
    readonly activeRoutes?: readonly Route[];
    readonly participantRules?: readonly Controller[];
    readonly participant?: ParticipantRole;
    readonly hasActionCollision?: boolean;
  },
): boolean {
  if (
    options.hasActionCollision === true ||
    hasExternalPolicyCapabilityRunner(worldId, collectParticipantPolicies(options.participant))
  ) {
    return false;
  }
  const usedActions = new Set<string>();
  const isOnlyWorld = areEffectsAndRequestsWorldOnly(worldId, new Set(worldActions), {
    effects: options.effects,
    ...(options.participantRules !== undefined && { participantRules: options.participantRules }),
    usedActions,
  });
  if (!isOnlyWorld) {
    return false;
  }
  for (const duty of options.duties ?? []) {
    usedActions.add(duty.action);
  }
  for (const route of options.activeRoutes ?? []) {
    const target = route.redirect ?? route.intercept;
    if (target !== undefined) {
      usedActions.add(target);
    }
  }
  return usedActions.size === worldActions.length;
}

function resolveWorldLessonActions(
  world: {
    readonly id: string;
    readonly resetAction?: string;
    readonly cleanupAction?: string;
  },
  allCaps: readonly Capability[] = [],
): {
  readonly resetAction: string;
  readonly resetBareAction: string;
  readonly hasResetCollision: boolean;
  readonly cleanup?: CleanupIntent;
  readonly duties?: CheckObjective["duties"];
  readonly hasCleanupCollision: boolean;
} {
  const resetBareAction = world.resetAction ?? "reset";
  const hasResetCollision = hasOtherCapWithAction(world.id, resetBareAction, { allCaps });
  let resetAction = resetBareAction;
  if (hasResetCollision) {
    resetAction = `${world.id}.${resetBareAction}`;
  }
  const cleanupBare = world.cleanupAction;
  if (cleanupBare === undefined) {
    return { resetAction, resetBareAction, hasResetCollision, hasCleanupCollision: false };
  }
  const hasCleanupCollision = hasOtherCapWithAction(world.id, cleanupBare, { allCaps });
  let cleanupAction = cleanupBare;
  if (hasCleanupCollision) {
    cleanupAction = `${world.id}.${cleanupBare}`;
  }
  return {
    resetAction,
    resetBareAction,
    hasResetCollision,
    hasCleanupCollision,
    cleanup: { action: cleanupAction, cap: world.id, reads: { subject: "subject" } },
    duties: [{ id: "cleanup.world", action: cleanupAction, after: [] }],
  };
}

function buildInteractiveStepRules(
  participantEvents: ReadonlySet<string>,
  options: {
    readonly readyOutcome?: string;
    readonly advancedOutcome?: string;
    readonly closedOutcome?: string;
    readonly stepAction: string;
    readonly stepCap?: string;
    readonly stepReads: Readonly<Record<string, string>>;
    readonly closeExit: Exit;
    readonly isFenced?: boolean;
    readonly refusedPort: string;
  },
): readonly Controller[] {
  const readyWhen = options.readyOutcome ?? "ready";
  const advancedWhen = options.advancedOutcome ?? "advanced";
  const closedWhen = options.closedOutcome ?? "closed";
  const stepRules: Controller[] = [];
  for (const when of [readyWhen, advancedWhen]) {
    if (!participantEvents.has(when)) {
      stepRules.push(buildInteractiveStepController(when, { ...options, isClose: false }));
    }
  }
  stepRules.push(buildInteractiveStepController(closedWhen, { ...options, isClose: true }));
  return stepRules;
}

function assertLessonViewPurpose(
  mode: string,
  views: readonly { readonly purpose: string }[] | undefined,
): void {
  if (mode === "evaluate" && views?.some((entry) => entry.purpose === "training")) {
    throw new Error("Evaluation evidence cannot feed training views");
  }
}

function participantPolicyFields(participant: {
  readonly policy?: CheckObjective["policy"];
  readonly policies?: CheckObjective["policies"];
}): Pick<CheckObjective, "policy" | "policies"> {
  return {
    ...(participant.policy !== undefined && { policy: participant.policy }),
    ...(participant.policies !== undefined && { policies: participant.policies }),
  };
}

export {
  assertLessonViewPurpose,
  buildInteractiveStepController,
  buildInteractiveStepRules,
  hasOtherCapWithAction,
  isWorldOnlyEffects,
  participantPolicyFields,
  resolveWorldLessonActions,
};
