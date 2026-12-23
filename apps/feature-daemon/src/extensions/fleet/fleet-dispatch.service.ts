import type { FleetTask } from "@seatd/protocol/fleet";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { type ClientPrincipal, formatPrincipal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { FeatureServices } from "#server/feature-ports.port.ts";
import type { createFleetObserver } from "./fleet-observer.service.ts";
import { BUDGET_EXHAUSTED } from "./task-accounting.policy.ts";

interface Outbox {
  find(episode: EpisodeId, key: string): StoredDelivery | undefined;
  stampMessage(sender: string, text: string): string;
  sizeRefusalOf(
    sender: string,
    message: {
      text: string;
      idempotencyKey: string;
      verbatim: undefined;
    },
  ): { reason: string } | undefined;
}

interface Deps {
  readonly outbox: Outbox;
  readonly managed?: { receipt(task: FleetTask): FleetTask | undefined };
  readonly features: Pick<FeatureServices, "messaging">;
  readonly observer: ReturnType<typeof createFleetObserver>;
  now(): number;
}

function keyOf(task: FleetTask): string {
  return `fleet:${task.id}:${task.attempt}`;
}

interface Dispatch {
  readonly caller: ClientPrincipal;
  readonly owner: SeatName | undefined;
  readonly task: FleetTask;
  readonly text: string;
}

function receipt(deps: Deps, task: FleetTask, row: StoredDelivery): FleetTask {
  const { messageId } = row;
  let deliveryState = row.state;
  // A native receipt may arrive after the pump stops looking for it.
  if (row.delivery === "channel" && row.state === "unverifiable") {
    deliveryState = deps.features.messaging.deliveryStatus(messageId)?.state ?? row.state;
  }
  return { ...task, messageId, deliveryState };
}

export type { Outbox };

// The outbox row is the link. There is no second database write to lose after a crash.
export function withReceipt(deps: Deps, task: FleetTask): FleetTask {
  const episode = parseSeatId(task.deliverySeatId ?? task.seatId);
  if (episode === undefined) {
    return task;
  }
  const row = deps.outbox.find(episode, keyOf(task));
  if (row === undefined) {
    return deps.managed?.receipt(task) ?? task;
  }
  return receipt(deps, task, row);
}

// Read, decide and enqueue in the same daemon turn. A replay is a read, even if the
// worker has exited, spent its budget or moved on since the first dispatch.
export function dispatch(deps: Deps, input: Dispatch): Result<FleetTask, string> {
  const { task, owner, caller } = input;
  const { outbox } = deps;
  const recipientEpisode = parseSeatId(task.seatId);
  if (recipientEpisode === undefined) {
    return err("assignment has no stable seat ID");
  }
  const idempotencyKey = keyOf(task);
  const text = `[fleet ${task.id}#${task.attempt}] ${input.text}`;
  const existing = outbox.find(recipientEpisode, idempotencyKey);
  if (existing !== undefined) {
    if (existing.text !== outbox.stampMessage(existing.sender, text)) {
      return err("this attempt already has a different brief");
    }
    return ok(receipt(deps, task, existing));
  }
  if (owner === undefined || !(task.state === "assigned" || task.state === "working")) {
    return err("dispatch requires a live assigned or working attempt");
  }
  if (task.budgetTokens !== undefined && (task.tokens ?? 0) >= task.budgetTokens) {
    return err(BUDGET_EXHAUSTED);
  }
  const sender = formatPrincipal(caller);
  const tooLarge = outbox.sizeRefusalOf(sender, { text, idempotencyKey, verbatim: undefined });
  if (tooLarge !== undefined) {
    return err(tooLarge.reason);
  }
  const sent = deps.features.messaging.sendMessage({
    recipient: owner,
    recipientEpisode,
    sender,
    text,
    idempotencyKey,
    isManaged: true,
  });
  if (!sent.ok) {
    return err("outbox refused the dispatch");
  }
  deps.observer.feed.note({ kind: "dispatch", id: task.id, at: deps.now() });
  return ok({ ...task, messageId: sent.value.messageId, deliveryState: sent.value.state });
}
