import { validateContractPayload } from "./contract-evidence.policy.ts";
import { capture, nextEvidence } from "./evidence.policy.ts";
import { cancelAwakeables, cancelTimer, drainFinalizers } from "./finalizer.policy.ts";
import { missingPorts } from "./keyed-coverage.policy.ts";
import type { Admission, AwakeableRecord, Cut, Entry, Input } from "./reactions.types.ts";
import {
  expireAwakeable as expirePendingAwakeable,
  expireTimer,
  hasPendingWaitRecord,
} from "./wait-expiry.policy.ts";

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
  const awakeables = cancelAwakeables(before.awakeables, oldKey, scopeId);
  const timer = cancelTimer(before.timer, oldKey, scopeId);
  const { request: _oldReq, receipt: _oldReceipt, choice: _oldChoice, ...clean } = before;
  return reduce(
    admission,
    {
      ...clean,
      ...(finalizers !== undefined && { finalizers }),
      ...(awakeables !== undefined && { awakeables }),
      ...(timer !== undefined && { timer }),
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

function duplicateTurn(before: Cut, input: Extract<Input, { kind: "keyed" }>, prior?: Entry): boolean {
  const state = before.keyedScopes?.[input.scope];
  if (input.eventId === undefined && state?.activeKey !== input.key) {
    return (
      before.archivedReplies?.some(
        (entry) =>
          entry.eventId === undefined &&
          entry.scope === input.scope &&
          entry.key === input.key &&
          entry.event === input.event &&
          Bun.deepEquals(entry.payload, input.payload),
      ) === true
    );
  }
  if (prior?.input.kind !== "keyed") {
    return false;
  }
  if (prior.input.event !== input.event || !Bun.deepEquals(prior.input.payload, input.payload)) {
    throw new Error("Conflicting keyed event payload");
  }
  return true;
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
  const current = before.keyedScopes?.[scopeId] ?? { epoch: 0, supersededKeys: [] };
  if (options.isStale) {
    return {
      ...before,
      archivedReplies: [
        ...(before.archivedReplies ?? []),
        { scope: scopeId, key, event, ...(eventId !== undefined && { eventId }), seq: options.seq, payload },
      ],
    };
  }
  if (current.activeKey === undefined || current.activeKey === key) {
    let { epoch } = current;
    if (current.activeKey === undefined) {
      epoch += 1;
    }
    const timer = cancelTimer(before.timer);
    const nextCut: Cut = {
      ...before,
      ...(timer !== undefined && { timer }),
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

function expirePendingWait(admission: Admission, before: Cut, step: Omit<Entry, "cut">): Cut | undefined {
  const firedTimer = expireTimer(admission, before, { seq: step.seq, at: step.at });
  if (firedTimer !== undefined) {
    return firedTimer;
  }
  const expiredAwake = expirePendingAwakeable(admission, before, { seq: step.seq, at: step.at });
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

const expireAwakeable: typeof expirePendingAwakeable = expirePendingAwakeable;

export { duplicateTurn, expireAwakeable, handleKeyed, resolveAwakeable, waiting };
