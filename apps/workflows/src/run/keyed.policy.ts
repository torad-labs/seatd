import { matchesShape } from "@seatd/workflow/schema-match";
import { capture, nextEvidence } from "./evidence.policy.ts";
import { cancelAllAwakeables, cancelScopeAwakeables, drainFinalizers } from "./finalizer.policy.ts";
import { apply } from "./proposal.policy.ts";
import type { Admission, AwakeableRecord, Cut, Entry, Input } from "./reactions.types.ts";

type ReduceFn = (
  admission: Admission,
  before: Cut,
  options: { readonly seq: number; readonly at: number },
) => Cut;

function validateContractPayload(admission: Admission, event: string, payload: unknown): void {
  const { contract } = admission.plan.objective;
  if (!contract) {
    return;
  }
  const registry = { ...contract.schemas, ...admission.plan.schemas };
  const shape = contract.emits?.[event] ?? contract.awakeables?.[event];
  if (shape !== undefined) {
    if (!matchesShape(shape, payload, registry)) {
      throw new Error(`Invalid payload for event ${event}`);
    }
    return;
  }
  for (const effect of Object.values(contract.effects)) {
    const outcomeShape = effect.outcomes[event];
    if (outcomeShape !== undefined) {
      if (!matchesShape(outcomeShape, payload, registry)) {
        throw new Error(`Invalid payload for event ${event}`);
      }
      return;
    }
  }
}

function resolveAwakeable(
  admission: Admission,
  before: Cut,
  options: {
    readonly input: Extract<Input, { kind: "awake" }>;
    readonly seq: number;
    readonly at: number;
    readonly reduce: ReduceFn;
  },
): Cut {
  if (before.phase === "closed") {
    throw new Error("Cannot resolve awakeable on a closed run");
  }
  const { token, payload } = options.input;
  const record = before.awakeables?.[token];
  if (record?.status !== "pending") {
    throw new Error(`Invalid or already-settled awakeable token: ${token}`);
  }
  if (
    record.submission &&
    (before.phase !== "waiting" ||
      before.receipt?.request.operation !== record.submission.operation ||
      before.receipt.request.action !== record.submission.action ||
      before.receipt.outcome !== record.submission.accepted)
  ) {
    throw new Error("Reply before acknowledgement or wrong submission");
  }
  if (options.at >= record.deadline || options.at >= before.deadline) {
    throw new Error(`Expired awakeable token: ${token}`);
  }
  if (record.scopeId !== undefined) {
    const scopeState = before.keyedScopes?.[record.scopeId];
    if (scopeState && record.epoch !== scopeState.epoch) {
      throw new Error(`Stale-epoch awakeable token: ${token}`);
    }
  }
  validateContractPayload(admission, record.port, payload);
  const updated: AwakeableRecord = { ...record, status: "resolved", payload };
  const next: Cut = {
    ...before,
    phase: "answered",
    event: record.port,
    eventPayload: payload,
    cause: options.seq,
    awakeables: { ...before.awakeables, [token]: updated },
  };
  return options.reduce(admission, next, { seq: options.seq, at: options.at });
}

function expireAwakeable(
  admission: Admission,
  before: Cut,
  options: { readonly seq: number; readonly at: number },
): Cut | undefined {
  const pending = Object.values(before.awakeables ?? {}).find(
    (entry) => entry.status === "pending" && options.at >= entry.deadline,
  );
  if (!pending) {
    return undefined;
  }
  const rule = Object.values(admission.plan.bank).find(
    (candidate) => typeof candidate.intent !== "string" && candidate.id === pending.ruleId,
  );
  const updated: AwakeableRecord = { ...pending, status: "expired" };
  const next: Cut & { values: NonNullable<Cut["values"]> } = {
    ...before,
    values: before.values ?? {},
    cause: options.seq,
    awakeables: { ...before.awakeables, [pending.token]: updated },
  };
  let { onExpire: onExpireIntent } = pending;
  if (
    onExpireIntent === undefined &&
    rule &&
    typeof rule.intent !== "string" &&
    rule.intent.kind === "awakeable"
  ) {
    onExpireIntent = rule.intent.onExpire;
  }
  if (onExpireIntent !== undefined) {
    return apply(admission, next, {
      seq: options.seq,
      at: options.at,
      id: pending.ruleId,
      intent: onExpireIntent,
    });
  }
  const finalizers = drainFinalizers(next.finalizers);
  return {
    ...next,
    ...(finalizers !== undefined && { finalizers }),
    phase: "closed",
    disposition: "expired",
    owner: admission.principal,
  };
}

function replaceKeyedScope(
  admission: Admission,
  before: Cut,
  options: {
    readonly input: Extract<Input, { kind: "keyed" }>;
    readonly oldKey: string;
    readonly current: { readonly epoch: number; readonly supersededKeys: readonly string[] };
    readonly seq: number;
    readonly at: number;
    readonly reduce: ReduceFn;
  },
): Cut {
  const { scope: scopeId, key, event, payload } = options.input;
  const { oldKey, current, seq, at, reduce } = options;
  const nextScopes = {
    ...before.keyedScopes,
    [scopeId]: {
      activeKey: key,
      epoch: current.epoch + 1,
      supersededKeys: [...current.supersededKeys, oldKey],
    },
  };
  const finalizers = drainFinalizers(before.finalizers, oldKey, scopeId);
  const awakeables = cancelScopeAwakeables(before.awakeables, oldKey, scopeId);
  const { request: _oldReq, receipt: _oldReceipt, choice: _oldChoice, ...clean } = before;
  return reduce(
    admission,
    {
      ...clean,
      ...(finalizers !== undefined && { finalizers }),
      ...(awakeables !== undefined && { awakeables }),
      keyedScopes: nextScopes,
      activeScopeId: scopeId,
      event,
      eventPayload: payload,
      phase: "answered",
      cause: seq,
    },
    { seq, at },
  );
}

function handleKeyed(
  admission: Admission,
  before: Cut,
  options: {
    readonly input: Extract<Input, { kind: "keyed" }>;
    readonly seq: number;
    readonly at: number;
    readonly reduce: ReduceFn;
  },
): Cut {
  if (before.phase === "closed") {
    throw new Error("Cannot deliver keyed event to a closed run");
  }
  const { scope: scopeId, key, event, payload } = options.input;
  const spec = admission.plan.scopes?.find((entry) => entry.kind === "keyed" && entry.id === scopeId);
  if (spec?.kind !== "keyed") {
    throw new Error(`Unknown keyed scope: ${scopeId}`);
  }
  if (!spec.events.includes(event)) {
    throw new Error(`Undeclared event ${event} for keyed scope ${scopeId}`);
  }
  validateContractPayload(admission, event, payload);
  const current = before.keyedScopes?.[scopeId] ?? { epoch: 0, supersededKeys: [] };
  if (current.supersededKeys.includes(key)) {
    return {
      ...before,
      archivedReplies: [
        ...(before.archivedReplies ?? []),
        { scope: scopeId, key, event, seq: options.seq, payload },
      ],
    };
  }
  if (current.activeKey === undefined || current.activeKey === key) {
    let { epoch } = current;
    if (current.activeKey === undefined) {
      epoch += 1;
    }
    const nextCut: Cut = {
      ...before,
      keyedScopes: {
        ...before.keyedScopes,
        [scopeId]: { activeKey: key, epoch, supersededKeys: current.supersededKeys },
      },
      activeScopeId: scopeId,
      event,
      eventPayload: payload,
      phase: "answered",
      cause: options.seq,
    };
    return options.reduce(admission, nextCut, { seq: options.seq, at: options.at });
  }
  if (spec.policy === "reject-duplicate") {
    throw new Error(`Keyed scope ${scopeId} already active for ${current.activeKey}`);
  }
  return replaceKeyedScope(admission, before, {
    input: options.input,
    oldKey: current.activeKey,
    current,
    seq: options.seq,
    at: options.at,
    reduce: options.reduce,
  });
}

function waiting(
  admission: Admission,
  before: Cut,
  options: { readonly step: Omit<Entry, "cut">; readonly reduce: ReduceFn },
): Cut {
  const { step, reduce } = options;
  if (step.input.kind === "awake") {
    return resolveAwakeable(admission, before, { input: step.input, seq: step.seq, at: step.at, reduce });
  }
  if (step.input.kind === "expire") {
    const expiredAwake = expireAwakeable(admission, before, { seq: step.seq, at: step.at });
    if (expiredAwake !== undefined) {
      return expiredAwake;
    }
    if (Object.values(before.awakeables ?? {}).some((entry) => entry.status === "pending")) {
      throw new Error("Deadline has not elapsed");
    }
  }
  const { frontier } = before;
  const { input, seq, at } = step;
  if (!frontier) {
    throw new Error("No registered evidence ports");
  }
  if (input.kind === "expire" && at >= before.deadline) {
    return { ...before, phase: "answered", event: "check.expired", cause: seq };
  }
  if (at >= before.deadline) {
    throw new Error("Evidence deadline elapsed");
  }
  if (input.kind === "observe") {
    return {
      ...before,
      frontier: capture(frontier, input.fact, {
        subject: admission.input,
        version: admission.version,
        ordinal: seq,
      }),
    };
  }
  const ready = nextEvidence(frontier);
  if (input.kind !== "reduce" || !ready) {
    throw new Error("No ready evidence");
  }
  const consumed = [...frontier.consumed, ready];
  const next = { ...before, frontier: { ...frontier, consumed } };
  if (consumed.length === frontier.ports.length) {
    return { ...next, phase: "pending", cause: seq };
  }
  return next;
}

function expireChoice(admission: Admission, before: Cut, seq: number): Cut {
  const { choice: _menu, ...cut } = before;
  const finalizers = drainFinalizers(cut.finalizers);
  const awakeables = cancelAllAwakeables(cut.awakeables);
  return {
    ...cut,
    ...(finalizers !== undefined && { finalizers }),
    ...(awakeables !== undefined && { awakeables }),
    phase: "closed",
    disposition: "expired",
    cause: seq,
    owner: admission.principal,
  };
}

export { expireAwakeable, expireChoice, handleKeyed, resolveAwakeable, waiting };
