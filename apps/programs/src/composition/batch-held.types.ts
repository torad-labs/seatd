import type { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { HeldTool } from "../run/lifetime.types.ts";
import type { HeldRecovery, StandsBehind } from "./held-recovery.types.ts";

/**
 * Something that keeps a batch from going on. Without `workspace` it is a place a finished slot
 * still occupies: its cleanup failed, or its result is uncertain. With `workspace` it is a slot that
 * has not started, because the failed cleanup of the earlier run `run` holds the workspace it needs.
 */
interface HeldPlace {
  readonly batch: string;
  readonly slot: string;
  readonly run: string;
  readonly reason: string;
  readonly tools: readonly HeldTool[];
  readonly workspace?: string;
  /** Nothing frees this by itself: `take` does, or `abandon` for an uncertain slot. */
  readonly isAnswerNeeded?: true;
}

interface BatchHoldsContext {
  readonly queue: Batches;
  readonly leases: Endpoints;
  readonly signal: AbortSignal;
  readonly recover: HeldRecovery["recover"];
  /** Where a batch's `take` is kept, and where what started each run is read. */
  readonly store: WorkflowStore;
  /** What a slot run that has not started stands behind. */
  standsBehind(run: string): readonly StandsBehind[];
  pump(): void;
  /** A look at the held places of batch `id` failed. */
  failed(id: string, error: unknown): void;
}

/** What a caller chose for a batch that cannot go on: stop and take, wait, or be asked. */
type Chosen = "take" | "wait" | "ask" | undefined;

export type { BatchHoldsContext, Chosen, HeldPlace };
