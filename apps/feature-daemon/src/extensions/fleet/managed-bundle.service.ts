import { MANAGED_UNKNOWN_BUNDLE, type ManagedRequest } from "@seatd/protocol/managed-pipes";
import { formatPrincipal } from "#kernel/principal.ts";
import { ok } from "#kernel/result.ts";
import type { Registration } from "./managed.port.ts";
import { type Context, DENIED, isReady, type Reply, refuse, workId } from "./managed-work.service.ts";
import { CAPACITY, createTaskManager } from "./task.service.ts";

type Bundle = Extract<ManagedRequest, { op: "reserve" | "release" }>;
function bundle(ctx: Context, request: Bundle): Reply {
  const { store } = ctx;
  const owner = formatPrincipal(ctx.caller);
  return store.transaction(() => {
    const previous = store.bundle(request.bundle);
    if (previous !== undefined) {
      if (previous.owner !== owner) {
        return DENIED;
      }
      if (request.op === "release") {
        const receipt = { ...previous.receipt, released: true };
        store.release({ owner, receipt });
        return ok(receipt);
      }
      if (JSON.stringify(previous.receipt.ids) !== JSON.stringify(request.ids)) {
        return refuse("bundle conflict");
      }
      return ok(previous.receipt);
    }
    if (request.op === "release") {
      store.fenceMissing(owner, request.bundle);
      return refuse(MANAGED_UNKNOWN_BUNDLE);
    }
    return newBundle(ctx, request);
  });
}
function newBundle(ctx: Context, request: Extract<ManagedRequest, { op: "reserve" }>): Reply {
  const { store } = ctx;
  const owner = formatPrincipal(ctx.caller);

  if (store.isFenced(owner, request.bundle)) {
    return ok({ bundle: request.bundle, ids: request.ids, released: true });
  }
  if (store.list().length + store.reserved() + request.ids.length > CAPACITY) {
    return refuse("insufficient fleet capacity");
  }
  if (request.ids.some((id) => store.get(id) !== undefined || store.slot(id) !== undefined)) {
    return refuse("reserved or used task id");
  }
  const receipt = { bundle: request.bundle, ids: request.ids, released: false };
  store.reserve({ owner, receipt });
  return ok(receipt);
}
function assign(
  ctx: Context,
  record: Registration,
  request: Extract<ManagedRequest, { op: "assign" }>,
): Reply {
  const { store, deps } = ctx;
  const reserved = store.bundle(request.bundle);
  if (reserved?.owner !== formatPrincipal(ctx.caller) || !reserved.receipt.ids.includes(request.id)) {
    return DENIED;
  }
  if (reserved.receipt.released) {
    return refuse("managed bundle released");
  }
  if (record.receipt.restore !== undefined) {
    // A claim belongs to one episode, and this launch may have another at any time.
    return refuse("a launch that comes back takes no assignment");
  }
  if (!isReady(ctx, record, request.episode)) {
    return refuse("managed worker is not ready");
  }
  const previous = store.get(request.id);
  if (previous === undefined && record.lastWork !== undefined && record.canReuse !== true) {
    return refuse("worker requires receiver handover or retirement");
  }
  const { goal, criteria, id, episode } = request;
  const changed = store.transaction(() => {
    const result = createTaskManager(store).change({
      request: { action: "assign", seat: record.seat, id, goal, criteria },
      seatId: episode,
      bundle: request.bundle,
      now: deps.now(),
    });
    if (result.ok && previous === undefined) {
      // Slot consumption, claim and inspection receipt must agree even if the connection drops here.
      const assignment = { id, attempt: result.value.attempt };
      store.bindWork(record, assignment);
      store.saveLaunch({ ...record, receipt: { ...record.receipt, assignment } });
    }
    return result;
  });
  if (!changed.ok) {
    return refuse(changed.error);
  }
  const active = store.active(episode);
  if (record.request.scoped === true && active !== undefined && workId(active) === workId(changed.value)) {
    deps.io.setWork(record, workId(active));
  }
  if (previous === undefined) {
    deps.note("assign", id);
  }
  return ok({ task: changed.value });
}

export { assign, bundle };
