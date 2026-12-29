import type { Batches, BatchRecord } from "../adapters/sqlite/batches.sqlite.ts";

/** The service a waiting slot waits for, and how many waiting slots, of any batch, are due a place before it. */
interface WaitsFor {
  readonly service: string;
  readonly ahead: number;
}

type Slot = BatchRecord["slots"][number];

interface WaitingView {
  readonly slots: readonly (Slot & { readonly waitsFor?: WaitsFor })[];
  /** The same of the batch's next waiting slot, and how many of its slots wait. */
  readonly waitsFor?: WaitsFor & { readonly slots: number };
}

/**
 * The batch's slots as its view shows them. While every place of its service is taken, each waiting slot
 * names the service and how many are ahead of it. A slot that waits only for a place of its own batch says
 * nothing. `held` are the finished slot runs whose failed cleanup keeps their places.
 */
function waitingView(queue: Batches, group: BatchRecord, held: readonly string[]): WaitingView {
  const { service } = group.batch;
  if (service === undefined || queue.places(group.id, held).length < service.capacity) {
    return { slots: group.slots };
  }
  const ahead = new Map(queue.waiting(group.id).map((row) => [row.run, row.ahead]));
  const [next] = ahead.values();
  if (next === undefined) {
    return { slots: group.slots };
  }
  const slots = group.slots.map((slot) => {
    const before = ahead.get(slot.run);
    if (before === undefined) {
      return slot;
    }
    return { ...slot, waitsFor: { service: service.id, ahead: before } };
  });
  return { slots, waitsFor: { service: service.id, ahead: next, slots: ahead.size } };
}

export { waitingView };
