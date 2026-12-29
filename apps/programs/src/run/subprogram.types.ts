import type { ProgramPlan } from "@seatd/program/reactions";
import type { Receipt, Request } from "./reactions.types.ts";

interface SubprogramRuntime {
  executeAction(
    parentRun: string,
    parentPlan: ProgramPlan,
    options: { readonly request: Request; readonly signal: AbortSignal },
  ): Promise<Receipt | undefined>;
  lookupReceipt(parentRun: string, operation: string): Receipt | undefined;
  closeChildrenOf(parentRun: string, options: { readonly signal: AbortSignal }): Promise<void>;
  onRunChanged(runId: string): void;
}

export type { SubprogramRuntime };
