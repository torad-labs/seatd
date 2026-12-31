import { evalExpr } from "@seatd/program/expr-eval";
import type { Controller, Exit, Fields } from "@seatd/program/reactions";
import { activeScopeOf, pushFinalizers } from "./finalizer.policy.ts";
import type { Admission, AwakeableRecord, Cut, TimerRecord } from "./reactions.types.ts";

const MAX_MICROSTEPS = 64;

function project(fields: Fields, bindings: Readonly<Record<string, string>>): Fields {
  return Object.fromEntries(
    Object.entries(bindings).map(([target, source]) => {
      const value = fields[source];
      if (value === undefined) {
        throw new Error(`Missing declared input ${source}`);
      }
      return [target, value];
    }),
  );
}

function evalArguments(
  reads: Readonly<Record<string, string>> | undefined,
  payload: Readonly<Record<string, Parameters<typeof evalExpr>[0]>> | undefined,
  options: { readonly values: Fields; readonly eventPayload: Fields },
): Record<string, Fields[string]> {
  const args: Record<string, Fields[string]> = {};
  if (reads) {
    Object.assign(args, project(options.values, reads));
  }
  for (const [key, expression] of Object.entries(payload ?? {})) {
    args[key] = evalExpr(expression, { state: options.values, event: options.eventPayload });
  }
  return args;
}

function hasAwakeableProof(cut: Cut): boolean {
  return Object.values(cut.awakeables ?? {}).some(
    (entry) => entry.port === cut.event && entry.status === "resolved",
  );
}

function buildAwakeableCut(
  admission: Admission,
  next: Cut & { values: Fields },
  options: {
    readonly seq: number;
    readonly at: number;
    readonly id: string;
    readonly intent: Extract<Exit, { kind: "awakeable" }>;
    readonly eventPayload: Fields;
  },
): Cut {
  const { seq, at, id, intent, eventPayload } = options;
  const run = admission.run ?? admission.binding.realm.run;
  const withCleanups = pushFinalizers(next, intent.onExit, { run, seq, values: next.values, eventPayload });
  const { id: scopeId, state: activeScope } = activeScopeOf(withCleanups);
  const epoch = activeScope?.epoch ?? 1;
  const token = `awake:${run}:${seq}:${intent.port}:${epoch}`;
  const record: AwakeableRecord = {
    token,
    port: intent.port,
    ruleId: id,
    epoch,
    ...(scopeId !== undefined && { scopeId }),
    ...(activeScope?.activeKey !== undefined && { scopeKey: activeScope.activeKey }),
    deadline: Math.min(withCleanups.deadline, at + intent.deadlineMs),
    onExpire: intent.onExpire,
    status: "pending",
  };
  return {
    ...withCleanups,
    phase: "waiting",
    cause: seq,
    rule: id,
    awakeables: { ...(withCleanups.awakeables ?? {}), [token]: record },
  };
}

function buildDelayCut(
  admission: Admission,
  next: Cut & { values: Fields },
  options: {
    readonly seq: number;
    readonly at: number;
    readonly id: string;
    readonly intent: Extract<Exit, { kind: "awakeable" }>;
    readonly eventPayload: Fields;
  },
): Cut {
  const { seq, at, id, intent, eventPayload } = options;
  const run = admission.run ?? admission.binding.realm.run;
  const withCleanups = pushFinalizers(next, intent.onExit, { run, seq, values: next.values, eventPayload });
  const { id: scopeId, state: activeScope } = activeScopeOf(withCleanups);
  const epoch = activeScope?.epoch ?? 1;
  const timer: TimerRecord = {
    id: `delay:${run}:${seq}:${epoch}`,
    ruleId: id,
    epoch,
    ...(scopeId !== undefined && { scopeId }),
    ...(activeScope?.activeKey !== undefined && { scopeKey: activeScope.activeKey }),
    deadline: Math.min(withCleanups.deadline, at + intent.deadlineMs),
    after: intent.onExpire,
    eventPayload,
    status: "pending",
  };
  return {
    ...withCleanups,
    phase: "waiting",
    cause: seq,
    rule: id,
    timer,
  };
}

function buildEmitStep(
  admission: Admission,
  next: Cut & { values: Fields },
  options: {
    readonly seq: number;
    readonly id: string;
    readonly intent: Extract<Exit, { kind: "emit" }>;
    readonly eventPayload: Fields;
    readonly depth: number;
  },
): { readonly stepCut: Cut; readonly controller: Controller; readonly frozenPayload: Fields } {
  const { seq, id, intent, eventPayload, depth } = options;
  if (depth >= MAX_MICROSTEPS) {
    throw new Error(`EMIT_CYCLE: microstep limit exceeded at ${intent.port}`);
  }
  const run = admission.run ?? admission.binding.realm.run;
  const withCleanups = pushFinalizers(next, intent.onExit, { run, seq, values: next.values, eventPayload });
  const frozenPayload = Object.freeze(
    evalArguments(intent.reads, intent.payload, { values: next.values, eventPayload }),
  );
  const targetRule = admission.plan.bank[intent.port];
  if (!targetRule || typeof targetRule.intent === "string") {
    throw new Error(`Missing controller for emitted port ${intent.port}`);
  }
  const controller: Controller = { ...targetRule, intent: targetRule.intent };
  const stepCut: Cut = {
    ...withCleanups,
    event: intent.port,
    eventPayload: frozenPayload,
    microsteps: [
      ...(withCleanups.microsteps ?? []),
      { from: next.event, port: intent.port, rule: id, payload: frozenPayload },
    ],
  };
  return { stepCut, controller, frozenPayload };
}

export { buildAwakeableCut, buildDelayCut, buildEmitStep, evalArguments, hasAwakeableProof, project };
