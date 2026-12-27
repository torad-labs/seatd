import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusTranscriptPort } from "./status-transcript.port.ts";

export interface StatusTranscriptMemory extends StatusTranscriptPort {
  set(seat: SeatName, text: string | undefined): void;
  remove(seat: SeatName): void;
}

export function createStatusTranscriptMemory(): StatusTranscriptMemory {
  const entries = new Map<SeatName, string>();
  return {
    latestAssistant: (seat: SeatName): string | undefined => entries.get(seat),
    set: (seat: SeatName, text: string | undefined): void => {
      if (text === undefined) {
        entries.delete(seat);
        return;
      }
      entries.set(seat, text);
    },
    remove: (seat: SeatName): void => {
      entries.delete(seat);
    },
  };
}
