import { isStateValue } from "@seatd/program/expr";
import { initialMonitors } from "@seatd/program/monitor";
import {
  type Fields,
  type ProgramPlan,
  verifyHistoricalPrefix,
  verifyReactions,
} from "@seatd/program/reactions";
import { isRecord, positive } from "@seatd/program/schema";
import { matchesShape } from "@seatd/program/schema-match";
import { idleWindow } from "./program-status.policy.ts";
import type { Admission, Cut, KeyedScopeState } from "./reactions.types.ts";
import { verifyServices, verifyTicket } from "./service-ticket.policy.ts";

function initialScopes(plan: Admission["plan"]): Record<string, KeyedScopeState> | undefined {
  const keyedEntries = (plan.scopes ?? []).filter((entry) => entry.kind === "keyed");
  if (keyedEntries.length > 0) {
    return Object.fromEntries(keyedEntries.map((entry) => [entry.id, { epoch: 0, supersededKeys: [] }]));
  }
  return undefined;
}

function resolveInputSubject(subject: string, inputFields: Fields | undefined): string {
  if (inputFields === undefined) {
    return subject;
  }
  if (!(isRecord(inputFields) && isStateValue(inputFields))) {
    throw new Error("Expected bounded JSON object for program input");
  }
  if (inputFields.subject === undefined) {
    return subject;
  }
  if (typeof inputFields.subject !== "string") {
    throw new Error("Expected string subject in program input");
  }
  if (subject !== "" && inputFields.subject !== subject) {
    throw new Error("Conflicting positional subject and input.subject");
  }
  if (subject === "") {
    return inputFields.subject;
  }
  return subject;
}

function assertDeclaredInputShape(
  plan: ProgramPlan,
  effectiveSubject: string,
  options: { readonly inputFields: Fields | undefined },
): void {
  const declaredShape = plan.input ?? plan.objective.contract?.input;
  if (declaredShape === undefined) {
    return;
  }
  const candidate: Record<string, Fields[string]> = { ...(options.inputFields ?? {}) };
  if (Object.hasOwn(declaredShape, "subject") && !Object.hasOwn(candidate, "subject")) {
    candidate.subject = effectiveSubject;
  }
  let checkShape = declaredShape;
  if (!Object.hasOwn(declaredShape, "subject") && Object.hasOwn(candidate, "subject")) {
    checkShape = { ...declaredShape, subject: "string" };
  }
  const registry = plan.schemas ?? plan.objective.contract?.schemas ?? {};
  if (!matchesShape(checkShape, candidate, registry)) {
    const expectedKeys = Object.keys(declaredShape).join(", ");
    throw new Error(`${plan.name}: program input does not match declared input schema (${expectedKeys})`);
  }
}

function validateProgramInput(
  plan: ProgramPlan,
  options: { readonly subject: string; readonly inputFields?: Fields | undefined },
): { readonly subject: string; readonly inputFields?: Fields } {
  const effectiveSubject = resolveInputSubject(options.subject, options.inputFields);
  assertDeclaredInputShape(plan, effectiveSubject, { inputFields: options.inputFields });
  return {
    subject: effectiveSubject,
    ...(options.inputFields !== undefined && { inputFields: options.inputFields }),
  };
}

function initial(admission: Admission, at: number): Cut {
  verifyReactions(admission.plan, admission.objective);
  return startingCut(admission, at);
}

function historicalStart(admission: Admission, at: number): Cut {
  verifyHistoricalPrefix(admission.plan, admission.objective);
  const { clusterStartedAt: _started, ...original } = startingCut(admission, at);
  return original;
}

function startingCut(admission: Admission, at: number): Cut {
  const { binding, objective, plan, principal, launchKey, input, inputFields, version } = admission;
  verifyTicket(admission);
  verifyServices(admission);
  const deadline = at + objective.timeoutMs;
  const names = [principal, launchKey, binding.launch, binding.child, binding.realm.id, binding.realm.run];
  if (
    !(
      names.every((name) => typeof name === "string" && name.length > 0 && !name.includes("\0")) &&
      [version, binding.generation, binding.realm.revision, deadline].every(positive) &&
      Number.isSafeInteger(at)
    ) ||
    at < 0 ||
    typeof input !== "string"
  ) {
    throw new Error("Invalid check admission");
  }
  validateProgramInput(plan, { subject: input, inputFields });
  const { requires } = plan.objective;
  let monitors: Cut["monitors"];
  if (plan.specs?.length) {
    monitors = initialMonitors(plan.specs);
  }
  const keyedScopes = initialScopes(plan);
  const base: Cut = {
    ...(objective.mode !== undefined && { mode: objective.mode }),
    ...(plan.clusters?.length && { clusterStartedAt: at }),
    phase: "pending",
    event: "program.started",
    cause: 0,
    deadline,
    ...(plan.initial && { values: plan.initial }),
    ...(monitors !== undefined && { monitors }),
    ...(keyedScopes !== undefined && { keyedScopes }),
    remaining:
      (plan.objective.contract?.limit ?? plan.objective.criterion?.limit ?? 1) +
      (plan.objective.duties?.length ?? 0),
    state: {},
  };
  if (requires?.length) {
    return idleWindow({
      ...base,
      phase: "waiting",
      frontier: { ports: requires, mailbox: [], consumed: [] },
    });
  }
  return base;
}

function replayStart(history: {
  admission: Admission;
  started: number;
  clusterThrough?: number;
  entries: readonly unknown[];
}): Cut {
  const { admission, started, clusterThrough } = history;
  if (
    history.clusterThrough !== undefined &&
    (!Number.isSafeInteger(history.clusterThrough) ||
      history.clusterThrough < 0 ||
      history.clusterThrough > history.entries.length)
  ) {
    throw new Error("Invalid historical cluster prefix");
  }

  if (clusterThrough === undefined) {
    return initial(admission, started);
  }
  return historicalStart(admission, started);
}

export { initial, replayStart, validateProgramInput };
