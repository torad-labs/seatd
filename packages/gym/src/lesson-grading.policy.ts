import { expr } from "@seatd/program/expr";
import type {
  Controller,
  Effect,
  Exit,
  GuardedBranch,
  Operations,
  Reducer,
  Shape,
} from "@seatd/program/program";
import type { ExaminerRole, LessonConfig, LessonGradingConfig } from "./gym.types.ts";
import { isPresent } from "./roles.ts";

type RoleOperation = Operations[string];

interface ResolvedLessonGrading {
  readonly proof: string;
  readonly extraBudget: number;
  readonly closeExit: Exit;
  readonly extraRules: readonly Controller[];
  readonly extraEffects: Readonly<Record<string, Effect>>;
  readonly sealedActions: readonly string[];
  readonly reservedEvents: readonly string[];
  readonly failureEvents: readonly string[];
  readonly gradingInputShape: Shape;
  readonly gradingReads: Readonly<Record<string, string>>;
}

function defaultReadsForShape(shape: Shape): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.keys(shape).map((key) => [key, key]));
}

function emptyLessonGrading(proof = "closed"): ResolvedLessonGrading {
  return {
    proof,
    extraBudget: 0,
    closeExit: { kind: "stop", disposition: "success" },
    extraRules: [],
    extraEffects: {},
    sealedActions: [],
    reservedEvents: [],
    failureEvents: [],
    gradingInputShape: {},
    gradingReads: {},
  };
}

function pickGradingActionName(
  examiner: ExaminerRole,
  grading: LessonGradingConfig,
): { readonly bareAction: string; readonly operation: RoleOperation | undefined } {
  const ops = examiner.operations;
  let defaultAction = "grade";
  if (ops !== undefined && !Object.hasOwn(ops, "grade")) {
    defaultAction = Object.keys(ops)[0] ?? "grade";
  }
  const bareAction = grading.action ?? defaultAction;
  return { bareAction, operation: ops?.[bareAction] };
}

function resolveGradingOutcomes(
  grading: LessonGradingConfig,
  operation: RoleOperation | undefined,
  passOutcome: string,
): {
  readonly outcomes: Record<string, Shape>;
  readonly failureOutcomes: readonly string[];
} {
  const opOutcomes = operation?.outcomes ?? {};
  const opFailureKeys = Object.keys(opOutcomes).filter((key) => key !== passOutcome);
  let explicitFail = grading.failOutcome;
  if (explicitFail === undefined && opFailureKeys.length > 0) {
    [explicitFail] = opFailureKeys;
  }
  if (explicitFail !== undefined && explicitFail === passOutcome) {
    throw new Error("Lesson grading passOutcome and failOutcome must be distinct");
  }
  const outcomes: Record<string, Shape> = {
    ...opOutcomes,
    [passOutcome]: grading.passShape ?? opOutcomes[passOutcome] ?? {},
  };
  if (explicitFail !== undefined) {
    outcomes[explicitFail] = grading.failShape ?? opOutcomes[explicitFail] ?? {};
  }
  const failureOutcomes = Object.keys(outcomes).filter((key) => key !== passOutcome);
  return { outcomes, failureOutcomes };
}

function buildActiveLessonGrading(
  examiner: ExaminerRole,
  effectiveGrading: LessonGradingConfig,
): ResolvedLessonGrading {
  const { bareAction, operation } = pickGradingActionName(examiner, effectiveGrading);
  const inputShape = effectiveGrading.input ?? operation?.input;
  const opOutcomeKeys = Object.keys(operation?.outcomes ?? {});
  const passOutcome = effectiveGrading.passOutcome ?? operation?.success ?? opOutcomeKeys[0] ?? "";
  if (!(isPresent(bareAction) && inputShape !== undefined && isPresent(passOutcome))) {
    throw new Error("Lesson grading requires non-empty action, input, and passOutcome");
  }
  if (examiner.endpoint?.actions.includes(bareAction) !== true) {
    throw new Error(`Examiner ${examiner.id} endpoint must declare grading action "${bareAction}"`);
  }
  const { outcomes, failureOutcomes } = resolveGradingOutcomes(effectiveGrading, operation, passOutcome);
  const qualifiedAction = `${examiner.id}.${bareAction}`;
  const reads = effectiveGrading.reads ?? defaultReadsForShape(inputShape);
  const extraRules: Controller[] = [
    {
      id: `grade.pass.${passOutcome}`,
      when: passOutcome,
      intent: { kind: "stop", disposition: "success" },
    },
    ...failureOutcomes.map(
      (failKey): Controller => ({
        id: `grade.fail.${failKey}`,
        when: failKey,
        intent: { kind: "stop", disposition: "failure" },
      }),
    ),
  ];
  return {
    proof: passOutcome,
    extraBudget: 1,
    closeExit: { kind: "request", action: qualifiedAction, cap: examiner.id, reads },
    extraRules,
    extraEffects: {
      [qualifiedAction]: {
        cap: examiner.id,
        input: inputShape,
        outcomes,
        ...(operation?.retry !== undefined && { retry: operation.retry }),
      },
    },
    sealedActions: [bareAction, qualifiedAction],
    reservedEvents: [passOutcome, ...failureOutcomes],
    failureEvents: failureOutcomes,
    gradingInputShape: inputShape,
    gradingReads: reads,
  };
}

function resolveLessonGrading(
  examiner: ExaminerRole,
  grading: LessonGradingConfig | undefined,
  options?: { readonly defaultProof?: string },
): ResolvedLessonGrading {
  let effectiveGrading = grading;
  if (
    effectiveGrading === undefined &&
    examiner.hasSynthesizedMonitor === true &&
    examiner.operations !== undefined &&
    Object.keys(examiner.operations).length > 0
  ) {
    effectiveGrading = {};
  }
  if (effectiveGrading === undefined) {
    return emptyLessonGrading(options?.defaultProof ?? "closed");
  }
  return buildActiveLessonGrading(examiner, effectiveGrading);
}

function fencedBranches(intent: Controller["intent"], refusedPort: string): readonly GuardedBranch[] {
  const validGuard = expr.state("validObservation");
  const fallback: GuardedBranch = { intent: { kind: "emit", port: refusedPort } };
  if (intent.kind === "match") {
    const guarded = intent.branches.map((branch): GuardedBranch => {
      if (branch.guard === undefined) {
        return { guard: validGuard, intent: branch.intent };
      }
      return { guard: expr.and(validGuard, branch.guard), intent: branch.intent };
    });
    return [...guarded, fallback];
  }
  return [{ guard: validGuard, intent }, fallback];
}

function wrapObservationFence(rule: Controller, refusedPort: string): Controller {
  return {
    ...rule,
    ...(rule.reads !== undefined && { reads: [...new Set(["validObservation", ...rule.reads])] }),
    emits: [...new Set([...(rule.emits ?? []), refusedPort])],
    intent: { kind: "match", branches: fencedBranches(rule.intent, refusedPort) },
  };
}

function combineSingleReducer(existing: Reducer, extra: Reducer): Reducer {
  const nextPatch: Record<string, string> = { ...existing.patch, ...extra.patch };
  for (const computedKey of Object.keys(extra.compute ?? {})) {
    delete nextPatch[computedKey];
  }
  const mergedCompute = { ...(existing.compute ?? {}), ...(extra.compute ?? {}) };
  return {
    id: existing.id,
    when: existing.when,
    patch: nextPatch,
    ...(Object.keys(mergedCompute).length > 0 && { compute: mergedCompute }),
  };
}

function mergeLessonReducers(
  baseReducers: readonly Reducer[],
  participantReducers: readonly Reducer[],
): readonly Reducer[] {
  const byWhen = new Map<string, Reducer>();
  for (const base of baseReducers) {
    byWhen.set(base.when, base);
  }
  for (const extra of participantReducers) {
    const existing = byWhen.get(extra.when);
    if (existing === undefined) {
      byWhen.set(extra.when, extra);
    } else {
      byWhen.set(extra.when, combineSingleReducer(existing, extra));
    }
  }
  return [...byWhen.values()];
}

function assertNoHarnessEventOverrides(
  rules: readonly Controller[],
  reservedEvents: ReadonlySet<string>,
): void {
  for (const rule of rules) {
    if (reservedEvents.has(rule.when)) {
      throw new Error(`Participant rule ${rule.id} cannot override harness event: ${rule.when}`);
    }
  }
}

function fenceParticipantStepRules(
  rules: readonly Controller[],
  options: {
    readonly mode: LessonConfig["mode"];
    readonly isFenced?: boolean;
    readonly turnEvents?: ReadonlySet<string>;
    readonly refusedPort: string;
  },
): readonly Controller[] {
  if (options.mode === "native" || options.isFenced === false) {
    return rules;
  }
  const turnSet = options.turnEvents ?? new Set(["ready", "advanced"]);
  return rules.map((rule) => {
    if (turnSet.has(rule.when)) {
      return wrapObservationFence(rule, options.refusedPort);
    }
    return rule;
  });
}

export type { ResolvedLessonGrading };
export {
  assertNoHarnessEventOverrides,
  defaultReadsForShape,
  emptyLessonGrading,
  fenceParticipantStepRules,
  mergeLessonReducers,
  resolveLessonGrading,
  wrapObservationFence,
};
