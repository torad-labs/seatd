import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { FleetTask } from "@seatd/protocol/fleet";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { formatPrincipal, type Principal } from "#kernel/principal.ts";
import { ok } from "#kernel/result.ts";
import { isManager } from "./fleet-access.policy.ts";
import type { ManagedDelivery, Registration } from "./managed.port.ts";
import { observe } from "./managed-observation.service.ts";
import { type Context, DENIED, type Reply, refuse, workId } from "./managed-work.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

const FLEET_ID = /^[0-9a-f]{64}$/u;
type Intent = Omit<ManagedDelivery, "updatedAt" | "receipt">;

// Entering a turn is positive input evidence, not a promise the turn has finished.
// An uncertain fence is never replayed; a later read can still find stronger evidence.
const STATES = {
  accepted: "queued",
  entered: "confirmed",
  applied: "confirmed",
  uncertain: "unverifiable",
  refused: "failed",
} as const;

function progress(store: TaskStore, intent: Intent, receipt: ActionReceipt, now: number): ManagedDelivery {
  // Another read or a racing duplicate may have committed newer evidence while the
  // socket was in flight. Receiver sequence, not reply order, decides the winner.
  const prior = store.delivery(intent.messageId);
  if (prior !== undefined && prior.receipt.seq >= receipt.seq) {
    return prior;
  }
  const { id, generation, seq, outcome, reason } = receipt;
  const row = {
    ...(prior ?? intent),
    updatedAt: now,
    receipt: { id, generation, seq, outcome, ...(reason !== undefined && { reason }) },
  };
  store.saveDelivery(row);
  return row;
}

function matchesInput(value: JsonValue | undefined, delivery: ManagedDelivery): boolean {
  const { receipt } = delivery;
  return (
    isJsonObjectValue(value) &&
    value.kind === "input" &&
    value.class === "ordinary" &&
    value.source === delivery.source &&
    value.expectedGeneration === receipt.generation &&
    (receipt.outcome !== "pending" || value.expectedChild === receipt.child) &&
    (value.workId ?? null) === delivery.workId &&
    isJsonObjectValue(value.payload) &&
    value.payload.text === delivery.text
  );
}

function history(deps: ManagedDeps, record: Registration, row: ManagedDelivery): ActionReceipt | null {
  return deps.io.history(record, row.receipt.id, {
    matches: (action: JsonValue | undefined) => matchesInput(action, row),
  });
}

async function evidence(deps: ManagedDeps, record: Registration, id: string): Promise<ActionReceipt | null> {
  if (record.receipt.status === "ready") {
    try {
      return await deps.io.exchange(record, { lookup: { sender: record.seat, id } });
    } catch (error) {
      // The socket may disappear between observing a live launcher and connecting.
      deps.io.logger.warn("managed delivery checking durable history", { kind: typeof error });
    }
  }
  return deps.io.history(record, id);
}
/** The episode a message was sent to, which the launch may have replaced since. */
function receiverOf(store: TaskStore, row: ManagedDelivery): Registration | undefined {
  const launch = store.launch(row.launchKey);
  if (launch === undefined || launch.source === row.source) {
    return launch;
  }
  return store.earlier(row.launchKey).find(({ source }) => source === row.source);
}
async function refresh(deps: ManagedDeps, store: TaskStore, row: ManagedDelivery): Promise<ManagedDelivery> {
  const { outcome, id, generation } = row.receipt;
  if (outcome !== "pending" && outcome !== "accepted" && outcome !== "uncertain") {
    return row;
  }
  const saved = receiverOf(store, row);
  if (saved === undefined) {
    throw new Error("missing delivery launch");
  }
  const record = observe(deps, store, saved);
  if (outcome === "pending") {
    const committed = history(deps, record, row);
    if (committed === null) {
      return store.delivery(row.messageId) ?? row;
    }
    return progress(store, row, committed, deps.now());
  }
  const latest = await evidence(deps, record, id);
  if (latest === null || latest.generation !== generation) {
    throw new Error("missing delivery evidence");
  }
  return progress(store, row, latest, deps.now());
}

function verdict(store: TaskStore, row: ManagedDelivery): { state: string; failureReason: string | null } {
  const { outcome, reason } = row.receipt;
  if (outcome === "pending") {
    return { state: "unverifiable", failureReason: null };
  }
  if (outcome === "accepted") {
    const status = receiverOf(store, row)?.receipt.status;
    if (status === "settled" || status === "exited" || status === "failed") {
      return { state: "failed", failureReason: "receiver exited before actuation" };
    }
  }
  if (outcome === "refused") {
    return { state: "failed", failureReason: reason ?? "managed input refused" };
  }
  return { state: STATES[outcome], failureReason: null };
}

async function statusReply(deps: ManagedDeps, store: TaskStore, saved: ManagedDelivery): Promise<Reply> {
  const row = await refresh(deps, store, saved);
  const { messageId, sender, recipient, text, idempotencyKey, enqueuedAt, updatedAt } = row;
  return ok({
    messageId,
    sender,
    recipient,
    text,
    idempotencyKey,
    enqueuedAt,
    updatedAt,
    ...verdict(store, row),
    // As for a native channel, evidence is keyed by identity, never by transcript text.
    normalizedHash: messageId,
    canWait: false,
    attempts: 1,
    baselineBytes: null,
    priorMatches: 0,
    lastCheck: null,
    route: "pipe",
    failureKind: null,
    waitsFor: null,
  });
}
function deliveryStatus(deps: ManagedDeps, caller: Principal, id: string): Promise<Reply> | undefined {
  // Fleet handles retain the original 64-hex action ID allowed by wire 1.
  if (!(id.startsWith("managed:") || FLEET_ID.test(id))) {
    return;
  }
  const store = deps.store(false);
  const row = store?.delivery(id);
  if (row === undefined || store === undefined) {
    return;
  }
  if (!isManager(caller) || formatPrincipal(caller) !== row.sender) {
    return Promise.resolve(DENIED);
  }
  return statusReply(deps, store, row);
}

async function replay(ctx: Context, intent: Intent, prior: ManagedDelivery): Promise<Reply | undefined> {
  if (
    prior.sender !== intent.sender ||
    prior.source !== intent.source ||
    prior.workId !== intent.workId ||
    prior.text !== intent.text ||
    prior.idempotencyKey !== intent.idempotencyKey
  ) {
    return refuse("managed message key conflict");
  }
  const row = await refresh(ctx.deps, ctx.store, prior);
  if (row.receipt.outcome === "pending") {
    return;
  }
  if (row.receipt.outcome === "refused") {
    return refuse("managed input refused");
  }
  return ok({ messageId: row.messageId, state: verdict(ctx.store, row).state });
}
function accepted(ctx: Context, intent: Intent, receipt: ActionReceipt): Reply {
  const row = progress(ctx.store, intent, receipt, ctx.deps.now());
  return ok({ messageId: row.messageId, state: verdict(ctx.store, row).state });
}

function dispatchKey(deps: ManagedDeps, task: FleetTask): string {
  return deps.io.dispatchId(workId(task));
}

// A single saved receipt links dispatch, status, show and archived attempts.
// No live episode or second write to the task row is needed to recover it.
function fleetReceipt(deps: ManagedDeps, task: FleetTask): FleetTask | undefined {
  const store = deps.store(false);
  const messageId = dispatchKey(deps, task);
  let row = store?.delivery(messageId);
  if (store === undefined || row === undefined || row.workId !== workId(task)) {
    return;
  }
  if (["accepted", "uncertain", "pending"].includes(row.receipt.outcome)) {
    const record = store.launch(row.launchKey);
    if (record?.source === row.source) {
      try {
        const latest = history(deps, record, row);
        if (latest !== null && latest.generation === row.receipt.generation) {
          row = progress(store, row, latest, deps.now());
        }
      } catch (error) {
        deps.io.logger.warn("managed dispatch history unavailable", { kind: typeof error });
      }
    }
  }
  return { ...task, messageId, deliveryState: verdict(store, row).state };
}

function messageIdOf(
  io: Pick<ManagedDeps["io"], "dispatchId">,
  { source }: Pick<Registration, "source">,
  id: string,
): string {
  return `managed:${io.dispatchId(JSON.stringify([source, id]))}`;
}
/** What became of a keyed message that went to an episode the launch has lost since: it is never sent to the next one. */
async function replayEarlier(ctx: Context, record: Registration, intent: Intent): Promise<Reply | undefined> {
  const { idempotencyKey } = intent;
  if (idempotencyKey === null || record.receipt.restore === undefined) {
    return;
  }
  const sent = ctx.store.earlier(record.request.launchKey).flatMap(({ source }) => {
    const messageId = messageIdOf(ctx.deps.io, { source }, idempotencyKey);
    const prior = ctx.store.delivery(messageId);
    if (prior === undefined) {
      return [];
    }
    return [{ prior, asked: { ...intent, messageId, source } }];
  });
  const [last] = sent;
  if (last === undefined) {
    return;
  }
  return (
    (await replay(ctx, last.asked, last.prior)) ?? refuse("managed delivery belongs to an earlier receiver")
  );
}

export {
  accepted,
  deliveryStatus,
  dispatchKey,
  fleetReceipt,
  type Intent,
  messageIdOf,
  replay,
  replayEarlier,
};
