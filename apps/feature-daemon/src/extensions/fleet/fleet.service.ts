import {
  FLEET_CAPABILITY,
  type FleetRequest,
  type FleetTask,
  parseFleetRequest,
} from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type ParseResult } from "@seatd/protocol/protocol-result";
import type { ClientPrincipal, Principal } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { FeatureServices } from "#server/feature-ports.port.ts";
import type {
  ExtensionCall,
  ExtensionVerb,
  ExtensionWaits,
  VerbExtension,
} from "#server/verb-extension.port.ts";
import { isManager, workerAction } from "./fleet-access.policy.ts";
import { dispatch, type Outbox, withReceipt } from "./fleet-dispatch.service.ts";
import { meterVerb } from "./fleet-meter.service.ts";
import type { Attempt, createFleetObserver, Usage } from "./fleet-observer.service.ts";
import { currentOwner, type Evidence, live, ownerOf } from "./fleet-recovery.service.ts";
import type { FleetSignalsSink } from "./fleet-signals.port.ts";
import { hasChanged, noteBudget, noteChange, noteFailedCheck } from "./fleet-signals.service.ts";
import type { ManagedService } from "./managed.service.ts";
import { isClaimed } from "./task.machine.ts";
import { createTaskManager, type Mutation } from "./task.service.ts";
import { BUDGET_EXHAUSTED, elapsed } from "./task-accounting.policy.ts";
import type { TaskStore } from "./task-store.port.ts";

type Reply = ParseResult<JsonObject>;
type Observer = ReturnType<typeof createFleetObserver>;

interface Deps extends Evidence {
  readonly managed?: ManagedService;
  readonly observer: Observer;
  readonly signals?: FleetSignalsSink;
  readonly features: Pick<FeatureServices, "seats" | "access" | "messaging">;
  readonly outbox: Outbox;
  now(): number;
  store(shouldCreate: boolean): TaskStore | undefined;
}

const DENIED = err({
  code: "PRINCIPAL_DENIED",
  reason: "fleet management requires a host, role or this task's worker",
} as const);

function refusal(reason: string): Reply {
  return err({ code: "BACKEND_DENIED", reason });
}

function snapshot(deps: Deps, after?: string): Reply {
  deps.managed?.usage.read();
  const {
    observer,
    features: { seats },
  } = deps;
  const store = deps.store(false);
  let tasks: readonly FleetTask[] = [];
  if (store !== undefined) {
    tasks = createTaskManager(store).list(deps.now());
  }
  const rows = seats.list().map((row) => observer.describe(row));
  return ok({
    ...observer.feed.since(after),
    interventions: observer.interventions.recent(),
    seats: rows,
    tasks: tasks.map((task) => withReceipt(deps, currentOwner(deps, task))),
  });
}

function targetOf(
  deps: Deps,
  store: TaskStore,
  options: { request: Mutation; owner: ReturnType<typeof live>; task: FleetTask | undefined },
): Result<string | undefined, string> {
  const { request, owner, task } = options;
  if (request.action !== "assign" && request.action !== "retry") {
    if (owner === undefined) {
      return ok(undefined);
    }
    return ok(task?.seatId);
  }
  if (request.action === "retry" && owner !== undefined && task !== undefined && isClaimed(task.state)) {
    return err("cancel the live attempt before retrying");
  }
  const target = live(deps.features.seats, request.seat);
  if (target === undefined) {
    return err("assignment needs a running seat");
  }
  const claimed = store
    .list()
    .find((active) => isClaimed(active.state) && ownerOf(deps, active)?.seat === target.seat);
  return ok(claimed?.seatId ?? target.id);
}

function mayChange(caller: Principal, request: Mutation): boolean {
  return isManager(caller) || (caller.kind === "seat" && workerAction(request));
}

function rejectedChange(
  deps: Deps,
  request: Mutation,
  { reason, task, owner }: { reason: string; task: FleetTask | undefined; owner: ReturnType<typeof live> },
): Reply {
  if (reason === BUDGET_EXHAUSTED && task !== undefined) {
    let seat = owner?.seat;
    if (request.action === "retry") {
      seat = live(deps.features.seats, request.seat)?.seat;
    }
    noteBudget(deps, task, seat);
  }
  return refusal(reason);
}

function change(deps: Deps, request: Mutation, caller: Principal): Reply {
  const { observer } = deps;
  if (!mayChange(caller, request)) {
    return DENIED;
  }
  const store = deps.store(request.action === "assign");
  const saved = store?.get(request.id);
  const task = saved?.task;
  const owner = task && ownerOf(deps, task);
  if (
    caller.kind === "seat" &&
    (owner?.seat !== caller.seat || (request.action === "fail" && task?.state === "reported"))
  ) {
    return DENIED;
  }
  if (store === undefined) {
    return refusal("unknown task");
  }
  const resolved = targetOf(deps, store, { request, owner, task });
  if (!resolved.ok) {
    return refusal(resolved.error);
  }
  const seatId = resolved.value;
  const now = deps.now();
  const changed = createTaskManager(store).change({ request, seatId, now });
  if (!changed.ok) {
    return rejectedChange(deps, request, { reason: changed.error, task, owner });
  }
  const next = changed.value;
  const didChange = hasChanged(task, next);
  if (didChange) {
    noteChange(deps, next, request);
  }
  if (didChange || (request.action === "archive" && saved?.isArchived === false)) {
    observer.feed.note({ kind: request.action, id: next.id, at: now });
  }
  return ok({ task: withReceipt(deps, currentOwner(deps, next)) });
}

function manage(
  deps: Deps,
  request: Extract<FleetRequest, { action: "show" | "snapshot" | "dispatch" | "check-failed" }>,
  caller: ClientPrincipal,
): Reply {
  if (request.action === "snapshot") {
    return snapshot(deps);
  }
  deps.managed?.usage.read(request);
  const record = deps.store(false)?.get(request.id, request.attempt);
  if (record === undefined) {
    return refusal("unknown task attempt");
  }
  if (request.action === "check-failed") {
    if (!noteFailedCheck(deps, record, request)) {
      return refusal("failed check does not match a reviewable report");
    }
    return ok({ task: withReceipt(deps, currentOwner(deps, record.task)) });
  }
  if (request.action === "dispatch") {
    const owner = ownerOf(deps, record.task)?.seat;
    const sent = dispatch(deps, {
      caller,
      task: record.task,
      owner,
      text: request.text,
    });
    if (!sent.ok) {
      if (sent.error === BUDGET_EXHAUSTED) {
        noteBudget(deps, record.task, owner);
      }
      return refusal(sent.error);
    }
    return ok({ task: currentOwner(deps, sent.value) });
  }
  if (record.isArchived) {
    return ok({ task: withReceipt(deps, record.task) });
  }
  return ok({ task: withReceipt(deps, currentOwner(deps, elapsed(record.task, deps.now()))) });
}

function tasksVerb(deps: Deps): ExtensionVerb {
  return {
    access: { callers: "everyone", attach: "never" },
    targetOf: () => undefined,
    parse(args: JsonObject | undefined): Result<ExtensionCall, string> {
      const parsed = parseFleetRequest(args);
      if (!parsed.ok) {
        return err(parsed.error.reason);
      }
      const request = parsed.value;
      if (request.action === "watch") {
        return ok({
          async wait(caller: Principal, waits: ExtensionWaits): Promise<Reply> {
            if (!isManager(caller)) {
              return DENIED;
            }
            deps.managed?.usage.read();
            await deps.observer.feed.wait(request.after, waits.ended());
            return snapshot(deps, request.after);
          },
        });
      }
      const normal = (caller: Principal): Reply => {
        if (
          request.action === "snapshot" ||
          request.action === "show" ||
          request.action === "dispatch" ||
          request.action === "check-failed"
        ) {
          if (!isManager(caller)) {
            return DENIED;
          }
          return manage(deps, request, caller);
        }
        return change(deps, request, caller);
      };
      const { managed } = deps;
      if (managed !== undefined && "id" in request && request.action !== "show") {
        return ok({
          wait: (caller: Principal) => {
            if ("attempt" in request && isManager(caller)) {
              managed.usage.read(request);
            }
            return managed.intercept(request, caller) ?? Promise.resolve(normal(caller));
          },
        });
      }
      return ok({ run: normal });
    },
  };
}

export function fleetExtension(deps: Deps): VerbExtension {
  const meter = meterVerb({
    features: deps.features,
    observer: deps.observer,
    owner(seat: SeatName, isRegistration: boolean): Attempt | undefined {
      const store = deps.store(false);
      const run = deps.features.seats.liveRun(seat);
      if (store === undefined || run === undefined) {
        return undefined;
      }
      // An adopted launcher's first snapshot can replay a turn from before a
      // handoff. The episode proves continuity of the pipe, not of the claim.
      if (isRegistration && deps.episodes.get(run)?.pipeOrigin !== undefined) {
        return undefined;
      }
      const task =
        store.active(formatSeatId(run)) ??
        store
          .list()
          .find((candidate) => isClaimed(candidate.state) && ownerOf(deps, candidate)?.seat === seat);
      if (task === undefined || task.state === "pending" || store.workLaunch(task) !== undefined) {
        return undefined;
      }
      return { id: task.id, attempt: task.attempt };
    },
    account(attempt: Attempt, usage: Usage): void {
      const store = deps.store(false);
      if (store !== undefined) {
        // Late usage follows retries. Observe the current cumulative cap, not an archived owner's.
        const priorTokens = store.get(attempt.id)?.task.tokens ?? 0;
        createTaskManager(store).accountAttempt(attempt, usage);
        const next = store.get(attempt.id)?.task;
        if (
          next?.budgetTokens !== undefined &&
          priorTokens < next.budgetTokens &&
          (next.tokens ?? 0) >= next.budgetTokens
        ) {
          noteBudget(deps, next, ownerOf(deps, next)?.seat);
        }
      }
    },
  });
  return {
    capabilities: [FLEET_CAPABILITY],
    verbs: new Map([
      ["fleet", tasksVerb(deps)],
      ["fleetMeter", meter],
    ]),
  };
}
