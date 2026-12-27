import type { DeliveryStatusArguments } from "@seatd/protocol/verbs-messaging";
import type { StoredDelivery } from "./delivery.types.ts";
import type { MessagingState } from "./messaging-state.service.ts";

/** Compare and arm without yielding. A row changed between the client's reads returns immediately. */
export async function waitDelivery(
  state: MessagingState,
  args: DeliveryStatusArguments,
  { connectionLost }: { connectionLost: AbortSignal },
): Promise<StoredDelivery | undefined> {
  const { messageId, change } = args;
  const { clock, repository } = state;
  const row = repository.get(messageId);
  if (
    !(change && row) ||
    row.state !== change.afterState ||
    change.timeoutMs === 0 ||
    connectionLost.aborted
  ) {
    return row;
  }
  const done = new AbortController();
  const cancel = (): void => done.abort();
  const timer = clock.setTimer(change.timeoutMs, cancel);
  connectionLost.addEventListener("abort", cancel, { once: true });
  try {
    await repository.nextChange(messageId, done.signal);
    return repository.get(messageId);
  } finally {
    clock.clearTimer(timer);
    connectionLost.removeEventListener("abort", cancel);
  }
}
