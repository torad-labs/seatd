import { evalExpr } from "@seatd/program/expr-eval";
import type { CleanupIntent, Fields } from "@seatd/program/reactions";
import type {
  AwakeableRecord,
  CleanupInput,
  Cut,
  FinalizerRecord,
  KeyedScopeState,
  TimerRecord,
} from "./reactions.types.ts";

function activeScopeOf(cut: Cut): { readonly id?: string; readonly state?: KeyedScopeState } {
  const { keyedScopes, activeScopeId } = cut;
  if (!keyedScopes) {
    return {};
  }
  if (activeScopeId !== undefined && Object.hasOwn(keyedScopes, activeScopeId)) {
    const state = keyedScopes[activeScopeId];
    return { id: activeScopeId, ...(state !== undefined && { state }) };
  }
  const entries = Object.entries(keyedScopes);
  if (entries.length === 1 && entries[0]) {
    return { id: entries[0][0], state: entries[0][1] };
  }
  return {};
}

/** Without a scope key, every pending awakeable is cancelled. */
function cancelAwakeables(
  awakeables: Cut["awakeables"],
  scopeKey?: string,
  scopeId?: string,
): Cut["awakeables"] {
  if (!awakeables) {
    return undefined;
  }
  const cancelled: Record<string, AwakeableRecord> = {};
  for (const [token, record] of Object.entries(awakeables)) {
    const matchesKey = scopeKey === undefined || record.scopeKey === scopeKey;
    const matchesScope = scopeId === undefined || record.scopeId === undefined || record.scopeId === scopeId;
    if (record.status === "pending" && matchesKey && matchesScope) {
      cancelled[token] = { ...record, status: "cancelled" };
    } else {
      cancelled[token] = record;
    }
  }
  return cancelled;
}

function cancelTimer(timer: Cut["timer"], scopeKey?: string, scopeId?: string): TimerRecord | undefined {
  if (!timer) {
    return undefined;
  }
  const matchesKey = scopeKey === undefined || timer.scopeKey === scopeKey;
  const matchesScope = scopeId === undefined || timer.scopeId === undefined || timer.scopeId === scopeId;
  if (timer.status === "pending" && matchesKey && matchesScope) {
    return { ...timer, status: "cancelled" };
  }
  return timer;
}

function drainFinalizers(
  finalizers: readonly FinalizerRecord[] | undefined,
  scopeKey?: string,
  scopeId?: string,
): readonly FinalizerRecord[] | undefined {
  if (!finalizers || finalizers.length === 0) {
    return finalizers;
  }
  return finalizers.map((entry) => {
    if (entry.status !== "armed") {
      return entry;
    }
    if (scopeKey !== undefined && entry.scopeKey !== scopeKey) {
      return entry;
    }
    if (scopeId !== undefined && entry.scopeId !== undefined && entry.scopeId !== scopeId) {
      return entry;
    }
    return { ...entry, status: "draining" as const };
  });
}

type Held = Pick<Cut, "finalizers" | "awakeables" | "timer">;

/** What a run still holds, as it stands once the run closes. Spread it over the closing cut. */
function released(cut: Held): Held {
  const finalizers = drainFinalizers(cut.finalizers);
  const awakeables = cancelAwakeables(cut.awakeables);
  const timer = cancelTimer(cut.timer);
  return {
    ...(finalizers !== undefined && { finalizers }),
    ...(awakeables !== undefined && { awakeables }),
    ...(timer !== undefined && { timer }),
  };
}

function buildFinalizerRecord(
  cleanup: CleanupIntent,
  context: {
    readonly id: string;
    readonly seq: number;
    readonly scopeId: string | undefined;
    readonly activeScope: KeyedScopeState | undefined;
    readonly values: Fields;
    readonly eventPayload: Fields;
  },
): FinalizerRecord {
  const args: Record<string, Fields[string]> = {};
  for (const [target, source] of Object.entries(cleanup.reads ?? {})) {
    const value = context.values[source];
    if (value !== undefined) {
      args[target] = value;
    }
  }
  for (const [target, expression] of Object.entries(cleanup.payload ?? {})) {
    args[target] = evalExpr(expression, { state: context.values, event: context.eventPayload });
  }
  const hasLateReads = cleanup.lateReads !== undefined && Object.keys(cleanup.lateReads).length > 0;
  return {
    id: context.id,
    seq: context.seq,
    action: cleanup.action,
    ...(cleanup.cap !== undefined && { cap: cleanup.cap }),
    ...(context.scopeId !== undefined && { scopeId: context.scopeId }),
    ...(context.activeScope?.activeKey !== undefined && { scopeKey: context.activeScope.activeKey }),
    epoch: context.activeScope?.epoch ?? 1,
    ...(Object.keys(args).length > 0 && { arguments: args }),
    ...(hasLateReads && { lateReads: { ...cleanup.lateReads } }),
    status: "armed",
  };
}

function pushFinalizers(
  cut: Cut,
  cleanups: readonly CleanupIntent[] | undefined,
  options: {
    readonly run: string;
    readonly seq: number;
    readonly values: Fields;
    readonly eventPayload: Fields;
  },
): Cut {
  if (!cleanups || cleanups.length === 0) {
    return cut;
  }
  const { id: scopeId, state: activeScope } = activeScopeOf(cut);
  const prior = cut.finalizers ?? [];
  const added = cleanups.map((cleanup, index) =>
    buildFinalizerRecord(cleanup, {
      id: `fin:${options.run}:${options.seq}:${prior.length + index}:${cleanup.action}`,
      seq: options.seq,
      scopeId,
      activeScope,
      values: options.values,
      eventPayload: options.eventPayload,
    }),
  );
  return { ...cut, finalizers: [...prior, ...added] };
}

// Ordinary admission is closed, but the endpoint still owns its resources.
function beginCleanup(cut: Cut): Cut {
  if (cut.phase !== "closed") {
    return cut;
  }
  const finalizers = drainFinalizers(cut.finalizers);
  const pending = { ...cut, ...(finalizers && { finalizers }), cleanup: "pending" as const };
  const { disposition } = cut;
  if (disposition === "success" || disposition === "graduated") {
    return { ...pending, disposition: "settling", pendingDisposition: disposition };
  }
  return pending;
}

function finishCleanup(before: Cut, { result, isResultKept }: Omit<CleanupInput, "kind">): Cut {
  if (before.phase !== "closed" || before.cleanup !== "pending") {
    throw new Error("No pending endpoint cleanup");
  }
  if (result === "proven" && before.finalizers?.some((entry) => entry.status !== "drained")) {
    throw new Error("Missing finalizer evidence");
  }
  const { pendingDisposition, ...cut } = before;
  if (!pendingDisposition) {
    return { ...cut, cleanup: result };
  }
  if (result === "failed" && !isResultKept) {
    return { ...cut, cleanup: result, disposition: "failure" };
  }
  return { ...cut, cleanup: result, disposition: pendingDisposition };
}

function nextFinalizer(before: Cut, id: string): FinalizerRecord {
  const list = before.finalizers ?? [];
  const draining = list.filter((entry) => entry.status === "draining");
  const top = draining.at(-1);
  if (before.cleanup === "failed" || !top || top.id !== id) {
    throw new Error(`Finalizer ${id} is not the next LIFO finalizer to drain`);
  }
  return top;
}

function handleDrainFinalizer(before: Cut, id: string): Cut {
  const top = nextFinalizer(before, id);
  if (top.request) {
    throw new Error("Claimed finalizer requires an application receipt");
  }
  return {
    ...before,
    finalizers: (before.finalizers ?? []).map((entry) => {
      if (entry.id === id) {
        return { ...entry, status: "drained" as const };
      }
      return entry;
    }),
  };
}

export {
  activeScopeOf,
  beginCleanup,
  cancelAwakeables,
  cancelTimer,
  drainFinalizers,
  finishCleanup,
  handleDrainFinalizer,
  nextFinalizer,
  pushFinalizers,
  released,
};
