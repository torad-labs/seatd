import { evalExpr } from "@seatd/workflow/expr-eval";
import type { CleanupIntent, Fields } from "@seatd/workflow/reactions";
import type { AwakeableRecord, Cut, FinalizerRecord, KeyedScopeState } from "./reactions.types.ts";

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

function cancelScopeAwakeables(
  awakeables: Cut["awakeables"],
  scopeKey: string,
  scopeId?: string,
): Cut["awakeables"] {
  if (!awakeables) {
    return undefined;
  }
  const cancelled: Record<string, AwakeableRecord> = {};
  for (const [token, record] of Object.entries(awakeables)) {
    const matchesScope = scopeId === undefined || record.scopeId === undefined || record.scopeId === scopeId;
    if (record.status === "pending" && record.scopeKey === scopeKey && matchesScope) {
      cancelled[token] = { ...record, status: "cancelled" };
    } else {
      cancelled[token] = record;
    }
  }
  return cancelled;
}

function cancelAllAwakeables(awakeables: Cut["awakeables"]): Cut["awakeables"] {
  if (!awakeables) {
    return undefined;
  }
  const updated: Record<string, AwakeableRecord> = {};
  for (const [token, record] of Object.entries(awakeables)) {
    if (record.status === "pending") {
      updated[token] = { ...record, status: "cancelled" };
    } else {
      updated[token] = record;
    }
  }
  return updated;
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
  const added: FinalizerRecord[] = cleanups.map((cleanup, index) => {
    const args: Record<string, Fields[string]> = {};
    for (const [target, source] of Object.entries(cleanup.reads ?? {})) {
      const value = options.values[source];
      if (value !== undefined) {
        args[target] = value;
      }
    }
    for (const [target, expression] of Object.entries(cleanup.payload ?? {})) {
      args[target] = evalExpr(expression, { state: options.values, event: options.eventPayload });
    }
    return {
      id: `fin:${options.run}:${options.seq}:${prior.length + index}:${cleanup.action}`,
      seq: options.seq,
      action: cleanup.action,
      ...(cleanup.cap !== undefined && { cap: cleanup.cap }),
      ...(scopeId !== undefined && { scopeId }),
      ...(activeScope?.activeKey !== undefined && { scopeKey: activeScope.activeKey }),
      epoch: activeScope?.epoch ?? 1,
      ...(Object.keys(args).length > 0 && { arguments: args }),
      status: "armed" as const,
    };
  });
  return { ...cut, finalizers: [...prior, ...added] };
}

function handleDrainFinalizer(before: Cut, id: string): Cut {
  const list = before.finalizers ?? [];
  const draining = list.filter((entry) => entry.status === "draining");
  const top = draining.at(-1);
  if (!top || top.id !== id) {
    throw new Error(`Finalizer ${id} is not the next LIFO finalizer to drain`);
  }
  return {
    ...before,
    finalizers: list.map((entry) => {
      if (entry.id === id) {
        return { ...entry, status: "drained" as const };
      }
      return entry;
    }),
  };
}

export {
  activeScopeOf,
  cancelAllAwakeables,
  cancelScopeAwakeables,
  drainFinalizers,
  handleDrainFinalizer,
  pushFinalizers,
};
