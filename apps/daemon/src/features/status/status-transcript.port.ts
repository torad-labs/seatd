import type { SeatName } from "#kernel/seat-name.ts";

/** The newest assistant text of the seat's transcript, which the daemon reads off its main loop. */
export interface StatusTranscriptPort {
  latestAssistant(seat: SeatName): string | undefined | Promise<string | undefined>;
}
