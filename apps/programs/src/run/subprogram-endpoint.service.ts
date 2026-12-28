import type { ClusterRuntimeContext } from "./cluster-service.service.ts";
import type { Lifetime, SubprogramLive } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";

function subprogramChecker(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly live: SubprogramLive },
): Checker {
  const { live } = options;
  return {
    current(): Binding | undefined {
      if (ctx.signal.aborted) {
        return undefined;
      }
      return live.binding;
    },
    async send(request: Request): Promise<Receipt | undefined> {
      if (!ctx.subprograms) {
        throw new Error("Subprogram coordinator is unavailable");
      }
      return await ctx.subprograms.executeAction(row.run, row.plan, {
        request,
        signal: ctx.signal,
      });
    },
    async lookup(request: Request, mode?: "recorded"): Promise<Receipt | undefined> {
      if (!ctx.subprograms) {
        throw new Error("Subprogram coordinator is unavailable");
      }
      const recorded = ctx.subprograms.lookupReceipt(row.run, request.operation);
      if (recorded !== undefined || mode === "recorded") {
        return recorded;
      }
      return await ctx.subprograms.executeAction(row.run, row.plan, {
        request,
        signal: ctx.signal,
      });
    },
  };
}

export { subprogramChecker };
