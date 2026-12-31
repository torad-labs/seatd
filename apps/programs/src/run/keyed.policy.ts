import { validateContractPayload } from "./contract-evidence.policy.ts";
import { capture, nextEvidence } from "./evidence.policy.ts";
import { cancelAwakeables, cancelTimer, drainFinalizers } from "./finalizer.policy.ts";
import { missingPorts } from "./keyed-coverage.policy.ts";
import type { Admission, AwakeableRecord, Cut, Entry, Input, KeyedScopeState } from "./reactions.types.ts";
import { expireAwakeable, expireTimer, hasPendingWaitRecord } from "./wait-expiry.policy.ts";

type ReduceFn = (
  admission: Admission,
  before: Cut,
  options: { readonly seq: number; readonly at: number },
) => Cut;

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

function isKeyQueued(cut: Cut, scopeId: string, key: string): boolean {
  return cut.queuedKeyed?.some((entry) => entry.scope === scopeId && entry.key === key) === true;
}

function isKeyActiveOrQueued(cut: Cut, scopeId: string, key: string): boolean {
  return cut.keyedScopes?.[scopeId]?.activeKey === key || isKeyQueued(cut, scopeId, key);
}

function isQuiescentWaitingCut(cut: Cut): boolean {
  if (cut.phase !== "waiting") {
    return false;
  }
  if (cut.frontier !== undefined && missingPorts(cut.frontier).length > 0) {
    return false;
  }
  return !Object.values(cut.awakeables ?? {}).some(
    (entry) => entry.status === "pending" && entry.submission !== undefined,
  );
}

type KeyedInput = Extract<Input, { kind: "keyed" }>;

function activateKey(before: Cut, input: KeyedInput, seq: number): Cut {
  const { scope, key, event, payload } = input;
  const current = before.keyedScopes?.[scope] ?? { epoch: 0, supersededKeys: [] };
  const old = current.activeKey;
  const isReplacement = old !== undefined && old !== key;
  let base = before;
  let state: KeyedScopeState = { ...current, activeKey: key, epoch: Math.max(1, current.epoch) };
  if (isReplacement) {
    const { request: _request, receipt: _receipt, choice: _choice, queuedKeyed, ...rest } = before;
    const remaining = queuedKeyed?.filter((queued) => queued.scope !== scope || queued.key !== old);
    const finalizers = drainFinalizers(before.finalizers, old, scope);
    const awakeables = cancelAwakeables(before.awakeables, old, scope);
    base = {
      ...rest,
      ...(remaining !== undefined && remaining.length > 0 && { queuedKeyed: remaining }),
      ...(finalizers !== undefined && { finalizers }),
      ...(awakeables !== undefined && { awakeables }),
    };
    state = { activeKey: key, epoch: current.epoch + 1, supersededKeys: [...current.supersededKeys, old] };
  }
  let timer = cancelTimer(before.timer);
  if (isReplacement) {
    timer = cancelTimer(before.timer, old, scope);
  }
  return {
    ...base,
    ...(timer !== undefined && { timer }),
    keyedScopes: { ...before.keyedScopes, [scope]: state },
    activeScopeId: scope,
    event,
    eventPayload: payload,
    phase: "answered",
    cause: seq,
  };
}

function validateKeyedScopeInput(
  admission: Admission,
  input: Extract<Input, { kind: "keyed" }>,
): NonNullable<Admission["plan"]["scopes"]>[number] & { readonly kind: "keyed" } {
  const { scope: scopeId, event, payload, eventId } = input;
  if (eventId !== undefined && (typeof eventId !== "string" || !eventId.trim() || eventId.includes("\0"))) {
    throw new Error("Expected a nonempty keyed event identity");
  }
  const spec = admission.plan.scopes?.find((entry) => entry.kind === "keyed" && entry.id === scopeId);
  if (spec?.kind !== "keyed") {
    throw new Error(`Unknown keyed scope: ${scopeId}`);
  }
  if (!spec.events.includes(event)) {
    throw new Error(`Undeclared event ${event} for keyed scope ${scopeId}`);
  }
  validateContractPayload(admission, event, payload);
  return spec;
}

function handleKeyed(
  admission: Admission,
  before: Cut,
  options: {
    readonly input: Extract<Input, { kind: "keyed" }>;
    readonly isStale: boolean;
    readonly seq: number;
    readonly at: number;
    readonly reduce: ReduceFn;
  },
): Cut {
  if (before.phase === "closed") {
    throw new Error("Cannot deliver keyed event to a closed run");
  }
  const spec = validateKeyedScopeInput(admission, options.input);
  const { scope: scopeId, key, event, payload, eventId } = options.input;
  const current: KeyedScopeState = before.keyedScopes?.[scopeId] ?? { epoch: 0, supersededKeys: [] };
  if (
    spec.policy === "reject-duplicate" &&
    (options.isStale || current.activeKey === key || isKeyQueued(before, scopeId, key))
  ) {
    throw new Error(`Keyed scope ${scopeId} rejected duplicate key ${key}`);
  }
  if (options.isStale) {
    return {
      ...before,
      archivedReplies: [
        ...(before.archivedReplies ?? []),
        { scope: scopeId, key, event, ...(eventId !== undefined && { eventId }), seq: options.seq, payload },
      ],
    };
  }
  const isSupersedingActiveScope =
    spec.policy === "replace-by-key" &&
    before.activeScopeId === scopeId &&
    current.activeKey !== undefined &&
    current.activeKey !== key;
  // Before the first reduction there is no turn to interrupt: a key can start the run.
  if (!(before.phase === "pending" || isSupersedingActiveScope || isQuiescentWaitingCut(before))) {
    return { ...before, queuedKeyed: [...(before.queuedKeyed ?? []), options.input] };
  }
  return options.reduce(admission, activateKey(before, options.input, options.seq), options);
}

// Admit one queued event at the idle boundary. Its reducer runs as the next
// ordinary journal step, with the usual failure, budget and replay semantics.
function settleQuiescentKeyedState(admission: Admission, transitioned: Cut, seq: number): Cut {
  let cut = transitioned;
  if (cut.phase === "closed" && cut.queuedKeyed !== undefined) {
    const { queuedKeyed: _discarded, ...closed } = cut;
    return closed;
  }
  if (!isQuiescentWaitingCut(cut)) {
    return cut;
  }
  const scope = cut.activeScopeId;
  const state = cut.keyedScopes?.[scope ?? ""];
  if (
    scope !== undefined &&
    state?.activeKey !== undefined &&
    admission.plan.scopes?.some(
      (spec) => spec.id === scope && spec.kind === "keyed" && spec.policy === "reject-duplicate",
    )
  ) {
    // The journal's stale-key index owns settled identities, not the live cut.
    const { activeKey: _key, ...released } = state;
    const { activeScopeId: _scope, ...rest } = cut;
    cut = { ...rest, keyedScopes: { ...cut.keyedScopes, [scope]: released } };
  }
  const { queuedKeyed, ...rest } = cut;
  const [head, ...tail] = queuedKeyed ?? [];
  if (head === undefined) {
    return cut;
  }
  return activateKey({ ...rest, ...(tail.length > 0 && { queuedKeyed: tail }) }, head, seq);
}

function expirePendingWait(admission: Admission, before: Cut, step: Omit<Entry, "cut">): Cut | undefined {
  const firedTimer = expireTimer(admission, before, { seq: step.seq, at: step.at });
  if (firedTimer !== undefined) {
    return firedTimer;
  }
  const expiredAwake = expireAwakeable(admission, before, { seq: step.seq, at: step.at });
  if (expiredAwake !== undefined) {
    return expiredAwake;
  }
  if (!hasPendingWaitRecord(before)) {
    return undefined;
  }
  if (step.at >= before.deadline) {
    return { ...before, phase: "answered", event: "check.expired", cause: step.seq };
  }
  throw new Error("Deadline has not elapsed");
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
    const expiredWait = expirePendingWait(admission, before, step);
    if (expiredWait !== undefined) {
      return expiredWait;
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
  if (missingPorts(next.frontier).length === 0) {
    return { ...next, phase: "pending", cause: seq };
  }
  return next;
}

export { handleKeyed, isKeyActiveOrQueued, resolveAwakeable, settleQuiescentKeyedState, waiting };
