import type { SeatName } from "#kernel/seat-name.ts";
import { type MessagingWorld, type PastedText, seatName } from "./_messaging-world.ts";

// What the parts of the messaging durability contract share: the daemons each test boots, the seats and
// keys it looks for, and the times and counts the memory world is set to.

/** How many seats a flood of distinct messages spreads over, so its keys name more than one transcript. */
const FLOOD_SEATS = 3;

/**
 * The daemons a part of the contract boots, each over a fresh outbox storage of its own, so one test's
 * rows never reach another's.
 */
export interface DurabilityDaemons {
  /** A daemon booted to ready, with each of `seats` spawned with an agent in its terminal. */
  boot(seats?: readonly string[]): Promise<MessagingWorld>;
  /** A daemon whose claim cache holds `FLOOD_CLAIM_KEYS` keys, with the flood's seats spawned. */
  bootFlood(): Promise<MessagingWorld>;
}

export const builderA = seatName("builder-a");

/** The keys the closed loop sends first, to clear the input line: Ctrl-A and Ctrl-K. */
export const CLEAR_KEYS = "\u0001\u000b";
export const ENTER = "\r";

/** The one failure a frame read reports while the screen library cannot render it. */
export const FRAME_UNREADABLE = "memory: the screen library failed to render the frame";

/** What the memory world's clock reads when its first daemon boots. */
export const WORLD_START_MS = 1000;
export const ONE_SECOND_MS = 1000;
/** How long past the confirm window a stopped daemon stays down in the test that outlasts the window. */
export const DOWNTIME_PAST_WINDOW_MS = 60_000;
/** The attempts the submit loop makes, as the memory world limits them, when its Enter never clears the input. */
export const LOOP_MAX_ATTEMPTS = 1;

/**
 * The claim-cache bound a flood daemon is configured with. A flood delivers and confirms one message more
 * than the cache holds, each through the real submit and screen services, so a small bound keeps that work
 * small. The cache's behavior past its bound does not depend on the bound's size.
 */
export const FLOOD_CLAIM_KEYS = 8;
export function floodSeat(n: number): SeatName {
  return seatName(`seat-${n % FLOOD_SEATS}`);
}

/** builder-a and the flood's seats. */
export const WITH_FLOOD_SEATS: readonly string[] = [
  "builder-a",
  ...Array.from({ length: FLOOD_SEATS }, (_unused, n) => `seat-${n}`),
];

/** Every text pasted under any of these daemons, oldest daemon first. */
export function pastedUnder(...daemons: readonly MessagingWorld[]): PastedText[] {
  return daemons.flatMap((daemon) => daemon.pasted);
}

/** The keys a bracketed paste of `text` sends. */
export function pasteOf(text: string): string {
  return `\u001b[200~${text}\u001b[201~`;
}
