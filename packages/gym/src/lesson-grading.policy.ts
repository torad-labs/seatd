import { expr } from "@seatd/program/expr";
import type { Controller, Effect, Exit, GuardedBranch, Reducer, Shape } from "@seatd/program/program";
import type { ExaminerRole, LessonConfig, LessonGradingConfig } from "./gym.types.ts";
import { isPresent } from "./roles.ts";

interface ResolvedLessonGrading {
  readonly proof: string;
  readonly extraBudget: number;
  readonly closeExit: Exit;
  readonly extraRules: readonly Controller[];
  readonly extraEffects: Readonly<Record<string, Effect>>;
  readonly sealedActions: readonly string[];
  readonly reservedEvents: readonly string[];
}

function defaultReadsForShape(shape: Shape): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.keys(shape).map((key) => [key, key]));
}

function resolveLessonGrading(
  examiner: ExaminerRole,
  grading: LessonGradingConfig | undefined,
): ResolvedLessonGrading {
  if (grading === undefined) {
    return {
      proof: "closed",
      extraBudget: 0,
      closeExit: { kind: "stop", disposition: "success" },
      extraRules: [],
      extraEffects: {},
      sealedActions: [],
      reservedEvents: [],
    };
  }
  const bareAction = grading.action ?? "grade";
  if (!(isPresent(bareAction) && isPresent(grading.passOutcome))) {
    throw new Error("Lesson grading requires non-empty action and passOutcome");
  }
  if (!examiner.endpoint?.actions.includes(bareAction)) {
    throw new Error(`Examiner ${examiner.id} endpoint must declare grading action "${bareAction}"`);
  }
  if (grading.failOutcome !== undefined && grading.failOutcome === grading.passOutcome) {
    throw new Error("Lesson grading passOutcome and failOutcome must be distinct");
  }
  const qualifiedAction = `${examiner.id}.${bareAction}`;
  const reads = grading.reads ?? defaultReadsForShape(grading.input);
  const outcomes: Record<string, Shape> = {
    [grading.passOutcome]: grading.passShape ?? {},
    ...(grading.failOutcome !== undefined && { [grading.failOutcome]: grading.failShape ?? {} }),
  };
  const extraRules: Controller[] = [
    {
      id: `grade.pass.${grading.passOutcome}`,
      when: grading.passOutcome,
      intent: { kind: "stop", disposition: "success" },
    },
  ];
  const reservedEvents = [grading.passOutcome];
  if (grading.failOutcome !== undefined) {
    reservedEvents.push(grading.failOutcome);
    extraRules.push({
      id: `grade.fail.${grading.failOutcome}`,
      when: grading.failOutcome,
      intent: { kind: "stop", disposition: "failure" },
    });
  }
  return {
    proof: grading.passOutcome,
    extraBudget: 1,
    closeExit: { kind: "request", action: qualifiedAction, cap: examiner.id, reads },
    extraRules,
    extraEffects: { [qualifiedAction]: { cap: examiner.id, input: grading.input, outcomes } },
    sealedActions: [bareAction, qualifiedAction],
    reservedEvents,
  };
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
      const mergedCompute = { ...(existing.compute ?? {}), ...(extra.compute ?? {}) };
      byWhen.set(extra.when, {
        id: existing.id,
        when: existing.when,
        patch: { ...existing.patch, ...extra.patch },
        ...(Object.keys(mergedCompute).length > 0 && { compute: mergedCompute }),
      });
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
  options: { readonly mode: LessonConfig["mode"]; readonly refusedPort: string },
): readonly Controller[] {
  if (options.mode === "native") {
    return rules;
  }
  return rules.map((rule) => {
    if (rule.when === "ready" || rule.when === "advanced") {
      return wrapObservationFence(rule, options.refusedPort);
    }
    return rule;
  });
}

export type { ResolvedLessonGrading };
export {
  assertNoHarnessEventOverrides,
  defaultReadsForShape,
  fenceParticipantStepRules,
  mergeLessonReducers,
  resolveLessonGrading,
  wrapObservationFence,
};
