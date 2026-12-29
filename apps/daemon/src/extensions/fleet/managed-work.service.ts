import type { FleetTask } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { type Err, err, ok, type ParseResult, type WireFailure } from "@seatd/protocol/protocol-result";
import type { ClientPrincipal } from "#kernel/principal.ts";
import { formatSeatId, parseSeatId } from "#kernel/seat-id.ts";
import type { ManagedDelivery, Registration } from "./managed.port.ts";
import { cancelInput } from "./managed-cancellation.service.ts";
import { liveEpisode } from "./managed-observation.service.ts";
import { isOwn } from "./managed-reservation.service.ts";
import { createTaskManager, type Mutation } from "./task.service.ts";
import { BUDGET_EXHAUSTED, isBudgetExhausted } from "./task-accounting.policy.ts";
import type { ManagedDeps, StoredTask, TaskStore } from "./task-store.port.ts";

type Reply = ParseResult<JsonObject>;
type Action = Extract<ManagedRequest, { op: "action" }>;
type Work = Extract<ManagedRequest, { attempt: number }>;

interface Context {
  readonly deps: ManagedDeps;
  readonly store: TaskStore;
  readonly caller: ClientPrincipal;
}
const DENIED = err({
  code: "PRINCIPAL_DENIED",
  reason: "managed operation requires the controlling principal",
} as const);
function refuse(reason: string): Err<WireFailure> {
  return err({ code: "BACKEND_DENIED", reason });
}
function isReady(ctx: Context, record: Registration, episode: string): boolean {
  return (
    record.receipt.episode === episode &&
    record.receipt.status === "ready" &&
    liveEpisode(ctx.deps, record) &&
    record.cancelling === undefined
  );
}
function workId(task: Pick<FleetTask, "id" | "attempt">): string {
  return `${task.id}:${task.attempt}`;
}
function perTask(ctx: Context, request: Action): string | undefined {
  const { action, task, episode } = request;
  const current = ctx.store.active(episode);
  if (action.kind === "drain" && task === undefined && action.workId === undefined) {
    return;
  }
  if (current === undefined) {
    if (task !== undefined || action.workId !== undefined) {
      return "unclaimed work";
    }
    return;
  }
  if (
    task === undefined ||
    task.id !== current.id ||
    task.attempt !== current.attempt ||
    action.workId !== workId(task)
  ) {
    return "wrong work fence";
  }
  if (current.state === "pending") {
    return "work has unmet dependencies";
  }
  if (action.class === "ordinary" && isBudgetExhausted(current)) {
    return BUDGET_EXHAUSTED;
  }
}
function fence(ctx: Context, record: Registration, request: Action): string | undefined {
  const { action, episode } = request;
  if (
    !isReady(ctx, record, episode) ||
    action.sender !== record.seat ||
    action.source !== record.source ||
    action.expectedChild !== record.receipt.child ||
    action.expectedGeneration !== record.receipt.generation
  ) {
    return "wrong owner, episode, source or generation";
  }
  if (action.kind === "cancel_work" || action.id.startsWith("daemon:")) {
    return "reserved managed control";
  }
  return perTask(ctx, request);
}
async function send(
  ctx: Context & { delivery?: ManagedDelivery },
  record: Registration,
  request: Action,
): Promise<ParseResult<{ readonly receipt: ActionReceipt & JsonObject }>> {
  const refusal = fence(ctx, record, request);
  if (refusal !== undefined) {
    return refuse(refusal);
  }
  const { action } = request;
  const { store, deps } = ctx;
  const { launchKey } = record.request;
  if (action.class === "ordinary") {
    if (request.task !== undefined) {
      store.bindWork(record, request.task);
    }
    // Never let an old drain receipt clear a newer admission, even when the reply is lost.
    store.saveLaunch({
      ...record,
      lastWork: action.workId ?? action.id,
      canReuse: false,
      lastAdmission: deps.io.ids.uuid(),
    });
  }
  const canHandover = action.kind === "drain" && store.canHandover(record, action.id);
  // The launcher may commit and exit before this daemon sees its reply.
  // Keep the exact admitted input recoverable without a live worker.
  if (ctx.delivery !== undefined && store.delivery(ctx.delivery.messageId) === undefined) {
    store.saveDelivery(ctx.delivery);
  }
  const receipt = await deps.io.exchange(record, { action });
  if (receipt === null) {
    return refuse("action receipt missing");
  }
  const current = store.launch(launchKey);
  if (
    canHandover &&
    receipt.drain?.handover === true &&
    receipt.drain.settlement &&
    receipt.drain.transport &&
    current !== undefined &&
    current.lastAdmission === record.lastAdmission &&
    current.receipt.episode === request.episode &&
    current.cancelling === undefined
  ) {
    store.saveLaunch({ ...current, canReuse: true });
  }
  return ok({ receipt: { ...receipt } });
}
function byEpisode(ctx: Pick<Context, "store" | "deps">, id: string): Registration | undefined {
  const episode = parseSeatId(id);
  if (episode === undefined) {
    return;
  }
  const stored = ctx.deps.episodes.get(episode);
  if (stored !== undefined) {
    return ctx.store.origin(formatSeatId(stored.pipeOrigin ?? stored.id));
  }
}
// Only active claims move on adoption. A closed attempt keeps its recorded seat ID.
// Also accept the current adopted episode when the immutable work binding and the
// episode chain both resolve to that exact launch, not another launch of its name.
function matchesEpisode(ctx: Context, task: FleetTask, episode: string): boolean {
  if (task.seatId === episode || task.deliverySeatId === episode) {
    return true;
  }
  const binding = ctx.store.workLaunch(task);
  if (binding === undefined || binding.receipt.episode !== episode) {
    return false;
  }
  return (
    byEpisode(ctx, task.seatId)?.source === binding.source &&
    byEpisode(ctx, episode)?.source === binding.source
  );
}
async function finish(ctx: Context, request: Work): Promise<Reply> {
  const { store } = ctx;
  const { id, attempt, episode } = request;
  const saved = store.get(id);
  if (saved === undefined || saved.task.attempt !== attempt || !matchesEpisode(ctx, saved.task, episode)) {
    return refuse("unknown or stale work fence");
  }
  const { task } = saved;
  const record = byEpisode(ctx, task.seatId);
  if (record !== undefined && !isOwn(record, ctx.caller)) {
    return DENIED;
  }
  if (saved.isArchived) {
    return replayWork(request, task);
  }
  if (record?.cancelling !== undefined && (request.op !== "cancel" || record.cancelling !== workId(task))) {
    return refuse("worker is cancelling");
  }
  return await settleWork(ctx, request, { record, saved });
}
function replayWork(request: Work, task: FleetTask): Reply {
  if (
    request.op === "archive" ||
    (request.op === "report" && task.artifact === request.artifact) ||
    (request.op === "cancel" && task.state === "cancelled")
  ) {
    return ok({ task });
  }
  return refuse("archived task conflict");
}
async function settleWork(
  ctx: Context,
  request: Work,
  input: { record: Registration | undefined; saved: StoredTask },
): Promise<Reply> {
  const { record, saved } = input;
  const { task, revision } = saved;
  const { deps, store } = ctx;
  const { id } = request;
  // A workflow archives evidence in its own graph. This is not a fleet verification.
  if (request.op === "archive" && record !== undefined && task.state === "reported") {
    store.save(task, "archived", { revision });
    deps.note("archive", id);
    return ok({ task });
  }
  let canReuse = false;
  if (
    request.op === "cancel" &&
    record !== undefined &&
    task.state !== "cancelled" &&
    task.state !== "reported"
  ) {
    if (task.state === "verified" || task.state === "failed") {
      return refuse("task is already closed");
    }
    canReuse = await cancelInput(deps, store, record, workId(task));
  }
  return changeWork(ctx, request, { record, task, canReuse });
}
function mutationOf(request: Work): Mutation {
  const { id, attempt } = request;
  if (request.op === "report") {
    return { action: "report" as const, id, attempt, artifact: request.artifact };
  }
  return { action: request.op, id, attempt };
}
function changeWork(
  ctx: Context,
  request: Work,
  input: { record: Registration | undefined; task: FleetTask; canReuse: boolean },
): Reply {
  const { deps, store } = ctx;
  const { task, record, canReuse } = input;
  const { id } = request;
  const mutation = mutationOf(request);
  return store.transaction(() => {
    const changed = createTaskManager(store).change({
      request: mutation,
      seatId: task.seatId,
      now: deps.now(),
    });
    if (!changed.ok) {
      return refuse(changed.error);
    }
    if (record !== undefined && request.op === "cancel") {
      const current = store.launch(record.request.launchKey);
      if (current?.cancelling === workId(task)) {
        const { cancelling: _cancel, ...base } = current;
        store.saveLaunch({ ...base, canReuse });
      }
    }
    deps.note(request.op, id);
    return ok({ task: changed.value });
  });
}

export { byEpisode, type Context, DENIED, finish, isReady, type Reply, refuse, send, workId };
