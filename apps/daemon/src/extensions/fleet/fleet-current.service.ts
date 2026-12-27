import type { FleetTask } from "@seatd/protocol/fleet";
import {
  FLEET_CURRENT_CAPABILITY,
  FLEET_CURRENT_VERSION,
  type FleetCurrentWork,
  isFleetCurrentWork,
  parseFleetCurrentRequest,
} from "@seatd/protocol/fleet-current";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type ParseResult } from "@seatd/protocol/protocol-result";
import { formatPrincipal, type Principal } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ExtensionCall, ExtensionVerb, VerbExtension } from "#server/verb-extension.port.ts";
import { type Evidence, ownerOf } from "./fleet-recovery.service.ts";
import { isClaimed } from "./task.machine.ts";
import { isBudgetExhausted } from "./task-accounting.policy.ts";
import { failedCountOf } from "./task-scheduling.service.ts";
import type { TaskStore } from "./task-store.port.ts";

type Reply = ParseResult<JsonObject>;

interface CurrentDeps extends Evidence {
  store(shouldCreate: boolean): TaskStore | undefined;
}

/** One reason for every case with nothing to show, so a refusal never says which of them it was. */
const NO_WORK = err({
  code: "BACKEND_DENIED",
  reason: "no active fleet assignment for this seat",
} as const);

/**
 * The seat's one active claim, held by the generation that is live now. Ownership is judged as the fleet judges a
 * worker's own `work` and `report`: the claim's recorded generation, or the one a pipe's re-registration proved
 * continuous with it, must be the run the daemon has live under this seat's name. A claim of an earlier run of a
 * reused name, another seat's claim, a released or closed attempt and an ambiguous ledger all show nothing.
 */
function currentOf(deps: CurrentDeps, seat: SeatName): FleetCurrentWork | undefined {
  // Read an existing ledger without requesting the creation of a new one.
  const store = deps.store(false);
  if (store === undefined) {
    return undefined;
  }
  const mine: { readonly task: FleetTask; readonly seatId: string }[] = [];
  for (const task of store.list().filter((candidate) => isClaimed(candidate.state))) {
    const owner = ownerOf(deps, task);
    if (owner?.seat === seat) {
      mine.push({ task, seatId: owner.id });
    }
  }
  const [only, ...others] = mine;
  if (only === undefined || others.length > 0) {
    return undefined;
  }
  return currentClaim(store, only);
}

/** Project only after the caller has established a unique owner for this exact attempt. */
function currentClaim(
  store: TaskStore,
  { task, seatId }: { readonly task: FleetTask; readonly seatId: string },
): FleetCurrentWork | undefined {
  const record = store.get(task.id, task.attempt);
  if (record === undefined || record.isArchived || record.task.seatId !== task.seatId) {
    return undefined;
  }
  const failedCount = failedCountOf(store, record.task);
  if (failedCount === undefined) {
    return undefined;
  }
  return currentWorkOf(record.task, seatId, { revision: record.revision, failedCount });
}

function currentReply(deps: CurrentDeps, caller: Principal): Reply {
  if (caller.kind !== "seat") {
    throw new Error(`fleetCurrent is seat-only, but ${formatPrincipal(caller)} reached it`);
  }
  const current = currentOf(deps, caller.seat);
  if (current === undefined) {
    return NO_WORK;
  }
  return ok({ version: FLEET_CURRENT_VERSION, current });
}

/**
 * What a seat may read of its own active claim: the allowlisted fields the wire contract names and no other.
 * Nothing is copied by spread, so a field added to a task later never reaches a seat by accident. The row is
 * judged by the contract before it is shown, so a legacy or damaged row is withheld, never repaired or trimmed.
 *
 * `seatId` is the generation that is live now and owns the claim, which the caller establishes first.
 * `pendingCount` counts prerequisites not yet verified, and the budget is exhausted where `work`, `retry` and
 * `dispatch` would refuse it.
 */
function currentWorkOf(
  task: FleetTask,
  seatId: string,
  progress: { readonly revision: number; readonly failedCount: number },
): FleetCurrentWork | undefined {
  if (!isClaimed(task.state)) {
    return undefined;
  }
  const candidate: JsonObject = {
    id: task.id,
    seatId,
    attempt: task.attempt,
    revision: progress.revision,
    updatedAt: task.updatedAt,
    goal: task.goal,
    criteria: task.criteria,
    state: task.state,
    pendingCount: task.pendingOn?.length ?? 0,
    failedCount: progress.failedCount,
    budgetExhausted: isBudgetExhausted(task),
  };
  if (isFleetCurrentWork(candidate)) {
    return candidate;
  }
  return undefined;
}

/**
 * The read-only verb behind `seatd fleet current`. It names no target: the caller is the seat whose own token it
 * presents. Any other principal hears PRINCIPAL_DENIED before its arguments are read, and nothing here writes,
 * dispatches or wakes.
 */
function fleetCurrentVerb(deps: CurrentDeps): ExtensionVerb {
  return {
    access: {
      callers: "seatOnly",
      attach: "never",
      mode: "observe",
      targetRelations: ["self"],
      isRealmFiltered: true,
    },
    targetOf: (): undefined => undefined,
    parse(args: JsonObject | undefined): Result<ExtensionCall, string> {
      const parsed = parseFleetCurrentRequest(args);
      if (!parsed.ok) {
        return err(parsed.error.reason);
      }
      return ok({ run: (caller: Principal): Reply => currentReply(deps, caller) });
    },
  };
}

function fleetCurrentExtension(deps: CurrentDeps): VerbExtension {
  return {
    capabilities: [FLEET_CURRENT_CAPABILITY],
    verbs: new Map([["fleetCurrent", fleetCurrentVerb(deps)]]),
  };
}

export { currentClaim, currentWorkOf, fleetCurrentExtension };
