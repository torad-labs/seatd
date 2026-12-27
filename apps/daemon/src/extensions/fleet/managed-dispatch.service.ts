import { isActionReceipt } from "@seatd/protocol/action-receipt";
import type { FleetRequest, FleetTask } from "@seatd/protocol/fleet";
import type { ManagedMessage } from "#features/messaging/messaging-verbs.handler.ts";
import { formatPrincipal, type Principal } from "#kernel/principal.ts";
import { ok } from "#kernel/result.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { isManager } from "./fleet-access.policy.ts";
import { live } from "./fleet-recovery.service.ts";
import type { Registration } from "./managed.port.ts";
import {
  accepted,
  deliveryStatus,
  dispatchKey,
  type Intent,
  messageIdOf,
  replay,
  replayEarlier,
} from "./managed-delivery.service.ts";
import { observe } from "./managed-observation.service.ts";
import {
  byEpisode,
  type Context,
  DENIED,
  finish,
  type Reply,
  refuse,
  send,
  workId,
} from "./managed-work.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

function errorKind(error: unknown): string {
  if (error instanceof Error) {
    return error.name;
  }
  return "unknown";
}
function busy(deps: ManagedDeps, error: unknown): Reply {
  deps.io.logger.warn("managed operation incomplete", {
    kind: errorKind(error),
  });
  return refuse("managed operation incomplete; reconcile the keyed receipt");
}

function message(deps: ManagedDeps, input: ManagedMessage): Promise<Reply> | undefined {
  if ("messageId" in input) {
    return deliveryStatus(deps, input.caller, input.messageId)?.catch((error: unknown) => busy(deps, error));
  }
  const { recipient, args, caller } = input;
  const run = deps.features.seats.liveRun(recipient);
  const store = deps.store(false);
  if (run === undefined || store === undefined) {
    return;
  }
  const episode = formatSeatId(run);
  const record = byEpisode({ store, deps }, episode);
  if (record === undefined) {
    return;
  }
  if (!isManager(caller) || formatPrincipal(record.owner) !== formatPrincipal(caller)) {
    return Promise.resolve(DENIED);
  }
  const active = store.active(episode);
  if (
    (active !== undefined && args.workId !== workId(active)) ||
    (active === undefined && args.workId !== undefined)
  ) {
    return Promise.resolve(refuse("managed message requires exact work fence"));
  }
  const failure = input.rawRefusal();
  if (failure !== undefined) {
    return Promise.resolve({ ok: false, error: failure });
  }
  return deliver({ caller, store, deps }, record, { args, task: active }).catch((error: unknown) =>
    busy(deps, error),
  );
}
const ACTION_NAME_LIMIT = 512;
async function deliver(
  ctx: Context,
  record: Registration,
  input: { args: Extract<ManagedMessage, { recipient: string }>["args"]; task: FleetTask | undefined },
): Promise<Reply> {
  const { args, task } = input;
  const { text, idempotencyKey, workId: work } = args;
  const { io } = ctx.deps;
  let id = idempotencyKey ?? io.ids.uuid();
  // A receiver key is local to one launch. Its public delivery handle must not
  // alias the same key on a replacement, even if the seat and sender match.
  const messageId = messageIdOf(io, record, id);
  if (
    id.length === 0 ||
    id.length > ACTION_NAME_LIMIT ||
    id.includes("\u0000") ||
    id.startsWith("managed:")
  ) {
    id = messageId;
  }
  const intent: Intent = {
    messageId,
    launchKey: record.request.launchKey,
    source: record.source,
    sender: formatPrincipal(ctx.caller),
    recipient: record.seat,
    text,
    idempotencyKey: idempotencyKey ?? null,
    workId: work ?? null,
    enqueuedAt: ctx.deps.now(),
  };
  return (
    (await replayEarlier(ctx, record, intent)) ?? (await inputAction(ctx, record, { text, id, task, intent }))
  );
}
function assignment(
  deps: ManagedDeps,
  store: TaskStore,
  request: Extract<FleetRequest, { id: string }>,
): { task: FleetTask | undefined; record: Registration | undefined } {
  if (request.action === "dispatch") {
    const task = store.get(request.id, request.attempt)?.task;
    if (task !== undefined) {
      return { task, record: store.workLaunch(task) ?? byEpisode({ deps, store }, task.seatId) };
    }
  }
  const task = store.get(request.id)?.task;
  let id = task?.seatId;
  if (request.action === "assign") {
    id = live(deps.features.seats, request.seat)?.id;
  }
  return { task, record: byEpisode({ deps, store }, id ?? "") };
}

function intercept(deps: ManagedDeps, request: FleetRequest, caller: Principal): Promise<Reply> | undefined {
  if (!("id" in request)) {
    return;
  }
  const store = deps.store(false);
  if (store === undefined) {
    return;
  }
  const { task, record } = assignment(deps, store, request);
  if (request.action === "retry") {
    const retry = live(deps.features.seats, request.seat);
    if (record !== undefined || (retry !== undefined && byEpisode({ deps, store }, retry.id) !== undefined)) {
      return Promise.resolve(refuse("use a fresh managed assignment"));
    }
  }
  if (record === undefined) {
    return;
  }
  if (!isManager(caller) || formatPrincipal(caller) !== formatPrincipal(record.owner)) {
    return Promise.resolve(DENIED);
  }
  if (request.action === "assign") {
    return Promise.resolve(refuse("managed worker requires a reservation"));
  }
  if (task === undefined || task.attempt !== request.attempt) {
    return Promise.resolve(refuse("stale managed attempt"));
  }
  return routed({ deps, store, caller }, record, { task, request });
}
function routed(
  ctx: Context,
  record: Registration,
  input: { task: FleetTask; request: FleetRequest },
): Promise<Reply> | undefined {
  const { request, task } = input;
  const { deps } = ctx;
  if (request.action === "cancel") {
    return finish(ctx, { op: "cancel", episode: task.seatId, id: task.id, attempt: task.attempt }).catch(
      (error: unknown) => busy(deps, error),
    );
  }
  if (request.action === "dispatch") {
    return dispatch(ctx, record, task, request.text).catch((error: unknown) => busy(deps, error));
  }
  if (record.cancelling !== undefined) {
    return Promise.resolve(refuse("managed work is cancelling"));
  }
}
async function dispatch(ctx: Context, record: Registration, task: FleetTask, text: string): Promise<Reply> {
  const id = dispatchKey(ctx.deps, task);
  const sender = formatPrincipal(ctx.caller);
  const idempotencyKey = `fleet:${workId(task)}`;
  const failure = ctx.deps.sizeRefusalOf(sender, { text, idempotencyKey, verbatim: true });
  if (failure !== undefined) {
    return { ok: false, error: failure };
  }
  const intent: Intent = {
    messageId: id,
    launchKey: record.request.launchKey,
    source: record.source,
    sender,
    recipient: record.seat,
    text,
    idempotencyKey,
    workId: workId(task),
    enqueuedAt: ctx.deps.now(),
  };
  const prior = ctx.store.delivery(id);
  const result = await inputAction(ctx, record, { id, text, task, intent });
  if (!result.ok) {
    return result;
  }
  if (typeof result.value.state !== "string") {
    throw new Error("missing managed delivery verdict");
  }
  if (prior === undefined) {
    ctx.deps.note("dispatch", task.id);
  }
  return ok({ task: { ...task, messageId: id, deliveryState: result.value.state } });
}

async function inputAction(
  ctx: Context,
  registration: Registration,
  input: { id: string; text: string; task: FleetTask | undefined; intent: Intent },
): Promise<Reply> {
  const { intent } = input;
  const prior = ctx.store.delivery(intent.messageId);
  if (prior !== undefined) {
    const result = await replay(ctx, intent, prior);
    if (result !== undefined) {
      return result;
    }
  }
  return await submit(ctx, registration, input);
}

async function submit(
  ctx: Context,
  registration: Registration,
  input: { id: string; text: string; task: FleetTask | undefined; intent: Intent },
): Promise<Reply> {
  const { id, text, task, intent } = input;
  const prior = ctx.store.delivery(intent.messageId);
  const record = observe(ctx.deps, ctx.store, registration);
  const { episode, generation, child, launchKey } = record.receipt;
  if (episode === undefined || generation === undefined || child === undefined) {
    return refuse("unregistered managed receiver");
  }
  if (
    prior !== undefined &&
    (prior.receipt.outcome !== "pending" ||
      prior.receipt.generation !== generation ||
      prior.receipt.child !== child)
  ) {
    return refuse("managed delivery belongs to an earlier receiver");
  }
  const delivery = {
    ...intent,
    updatedAt: ctx.deps.now(),
    receipt: { id, generation, child, outcome: "pending", seq: 0 } as const,
  };
  const result = await send({ ...ctx, delivery }, record, {
    op: "action",
    launchKey,
    episode,
    ...(task !== undefined && { task: { id: task.id, attempt: task.attempt } }),
    action: {
      sender: record.seat,
      source: record.source,
      id,
      class: "ordinary",
      kind: "input",
      expectedGeneration: generation,
      expectedChild: child,
      ...(task !== undefined && { workId: workId(task) }),
      payload: { text },
    },
  });
  if (!result.ok) {
    return result;
  }
  const { receipt } = result.value;
  if (!isActionReceipt(receipt)) {
    return refuse("missing managed receipt");
  }
  const response = accepted(ctx, intent, receipt);
  if (receipt.outcome === "refused") {
    return refuse("managed input refused");
  }
  return response;
}

export { busy, intercept, message };
