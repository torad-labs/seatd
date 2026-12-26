import { evalExpr } from "@seatd/workflow/expr-eval";
import type { CleanupIntent, Fields } from "@seatd/workflow/reactions";
import type { Cut, FinalizerRecord } from "./reactions.types.ts";

function drainFinalizers(
  finalizers: readonly FinalizerRecord[] | undefined,
  scopeKey?: string,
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
    return { ...entry, status: "draining" as const };
  });
}

function pushFinalizers(
  cut: Cut,
  cleanups: readonly CleanupIntent[] | undefined,
  options: { readonly seq: number; readonly values: Fields; readonly eventPayload: Fields },
): Cut {
  if (!cleanups || cleanups.length === 0) {
    return cut;
  }
  const [activeScope] = Object.values(cut.keyedScopes ?? {});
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
      id: `fin:${options.seq}:${prior.length + index}:${cleanup.action}`,
      seq: options.seq,
      action: cleanup.action,
      ...(cleanup.cap !== undefined && { cap: cleanup.cap }),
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

export { drainFinalizers, handleDrainFinalizer, pushFinalizers };
