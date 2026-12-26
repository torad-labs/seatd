import { capture, nextEvidence } from "./evidence.policy.ts";
import { drainFinalizers } from "./finalizer.policy.ts";
import { apply } from "./proposal.policy.ts";
import type { Admission, AwakeableRecord, Cut, Entry, Input } from "./reactions.types.ts";

type ReduceFn = (admission: Admission, before: Cut, options: { seq: number }) => Cut;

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
  const { token, payload } = options.input;
  const record = before.awakeables?.[token];
  if (record?.status !== "pending") {
    throw new Error(`Invalid or already-settled awakeable token: ${token}`);
  }
  if (options.at >= record.deadline || options.at >= before.deadline) {
    throw new Error(`Expired awakeable token: ${token}`);
  }
  const [scopeState] = Object.values(before.keyedScopes ?? {});
  if (scopeState && record.epoch !== scopeState.epoch) {
    throw new Error(`Stale-epoch awakeable token: ${token}`);
  }
  const updated: AwakeableRecord = { ...record, status: "resolved", payload };
  const next: Cut = {
    ...before,
    phase: "answered",
    event: record.port,
    eventPayload: payload,
    cause: options.seq,
    awakeables: { ...before.awakeables, [token]: updated },
  };
  return options.reduce(admission, next, { seq: options.seq });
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
  if (rule && typeof rule.intent !== "string" && rule.intent.kind === "awakeable") {
    return apply(admission, next, { seq: options.seq, id: rule.id, intent: rule.intent.onExpire });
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

function cancelScopeAwakeables(awakeables: Cut["awakeables"], oldKey: string): Cut["awakeables"] {
  if (!awakeables) {
    return undefined;
  }
  const cancelled: Record<string, AwakeableRecord> = {};
  for (const [token, record] of Object.entries(awakeables)) {
    if (record.status === "pending" && record.scopeKey === oldKey) {
      cancelled[token] = { ...record, status: "cancelled" };
    } else {
      cancelled[token] = record;
    }
  }
  return cancelled;
}

function handleKeyed(
  admission: Admission,
  before: Cut,
  options: {
    readonly input: Extract<Input, { kind: "keyed" }>;
    readonly seq: number;
    readonly reduce: ReduceFn;
  },
): Cut {
  const { scope: scopeId, key, event, payload } = options.input;
  const spec = admission.plan.scopes?.find((entry) => entry.kind === "keyed" && entry.id === scopeId);
  if (spec?.kind !== "keyed") {
    throw new Error(`Unknown keyed scope: ${scopeId}`);
  }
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
    const nextScopes = {
      ...before.keyedScopes,
      [scopeId]: { activeKey: key, epoch, supersededKeys: current.supersededKeys },
    };
    const nextCut: Cut = {
      ...before,
      keyedScopes: nextScopes,
      event,
      eventPayload: payload,
      phase: "answered",
      cause: options.seq,
    };
    return options.reduce(admission, nextCut, { seq: options.seq });
  }
  if (spec.policy === "reject-duplicate") {
    throw new Error(`Keyed scope ${scopeId} already active for ${current.activeKey}`);
  }
  const oldKey = current.activeKey;
  const nextScopes = {
    ...before.keyedScopes,
    [scopeId]: {
      activeKey: key,
      epoch: current.epoch + 1,
      supersededKeys: [...current.supersededKeys, oldKey],
    },
  };
  const finalizers = drainFinalizers(before.finalizers, oldKey);
  const awakeables = cancelScopeAwakeables(before.awakeables, oldKey);
  const { request: _oldReq, receipt: _oldReceipt, choice: _oldChoice, ...clean } = before;
  const nextCut: Cut = {
    ...clean,
    ...(finalizers !== undefined && { finalizers }),
    ...(awakeables !== undefined && { awakeables }),
    keyedScopes: nextScopes,
    event,
    eventPayload: payload,
    phase: "answered",
    cause: options.seq,
  };
  return options.reduce(admission, nextCut, { seq: options.seq });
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
  return {
    ...cut,
    ...(finalizers !== undefined && { finalizers }),
    phase: "closed",
    disposition: "expired",
    cause: seq,
    owner: admission.principal,
  };
}

export { expireAwakeable, expireChoice, handleKeyed, resolveAwakeable, waiting };
