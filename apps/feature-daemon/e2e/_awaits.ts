import type { DeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";
import { type BootedDaemon, unwrap } from "./_harness.ts";

/** What a wait needs of a daemon: its manual clock, and a host connection to ask through. */
type WaitedDaemon = Pick<BootedDaemon, "root" | "host">;

/** What an error says the daemon never showed. */
interface AwaitOptions {
  readonly what: string;
  /** Use a single millisecond per yield when a real child must answer within a daemon deadline. */
  readonly clockSliceMs?: number | undefined;
}

/** The states a delivery is waited on to reach. */
interface DeliveryOptions {
  readonly states: readonly string[];
}

/** The answer a seat's `alive` is waited on to give. */
interface AliveOptions {
  readonly isAlive: boolean;
}

/** How many slices a wait advances the manual clock before it gives up, and how far each slice moves it. */
const MAX_SLICES = 5000;
const CLOCK_SLICE_MS = 20;

/**
 * Advances the manual clock a slice at a time, yielding to real I/O, until the probe answers. The
 * messaging pump, a submit's polls and a restart's reap check all wait on this clock.
 */
export async function awaitValue<T>(
  daemon: WaitedDaemon,
  probe: () => Promise<T | undefined> | T | undefined,
  options: AwaitOptions,
): Promise<T> {
  for (let slice = 0; slice < MAX_SLICES; slice += 1) {
    const found = await probe();
    if (found !== undefined) {
      return found;
    }
    daemon.root.clock.advance(options.clockSliceMs ?? CLOCK_SLICE_MS);
    await Bun.sleep(1);
  }
  throw new Error(`the daemon never showed ${options.what}`);
}

/** Waits until the message's delivery is in one of `states`, and answers its row. */
export function awaitDelivery(
  daemon: WaitedDaemon,
  messageId: string,
  options: DeliveryOptions,
): Promise<DeliveryStatusResult> {
  return awaitValue(
    daemon,
    async (): Promise<DeliveryStatusResult | undefined> => {
      const row = unwrap(await daemon.host.deliveryStatus(messageId));
      if (options.states.includes(row.state)) {
        return row;
      }
      return undefined;
    },
    { what: `message ${messageId} in ${options.states.join(" or ")}` },
  );
}

/** Waits until the daemon no longer holds the seat alive. `what` says so in the error if it never happens. */
export async function awaitSeatGone(
  daemon: WaitedDaemon,
  seat: string,
  options: AwaitOptions,
): Promise<void> {
  await awaitValue(
    daemon,
    async (): Promise<true | undefined> => {
      if (unwrap(await daemon.host.alive(seat)).isAlive) {
        return undefined;
      }
      return true;
    },
    options,
  );
}

/**
 * Waits until the daemon answers `alive` for the seat, and the answer is the expected one. A refused
 * answer is looked at again.
 */
export async function awaitAlive(daemon: WaitedDaemon, seat: string, expected: AliveOptions): Promise<void> {
  await awaitValue(
    daemon,
    async (): Promise<true | undefined> => {
      const alive = await daemon.host.alive(seat);
      if (alive.ok && alive.value.isAlive === expected.isAlive) {
        return true;
      }
      return undefined;
    },
    { what: `seat ${seat} alive=${expected.isAlive}` },
  );
}
