import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusEpisodeSnapshot } from "./status.types.ts";
import type { StatusEpisodesPort } from "./status-episodes.port.ts";

export interface StatusEpisodesMemory extends StatusEpisodesPort {
  set(seat: SeatName, record: StatusEpisodeSnapshot): void;
  remove(seat: SeatName): void;
}

export function createStatusEpisodesMemory(): StatusEpisodesMemory {
  const entries = new Map<SeatName, StatusEpisodeSnapshot>();
  return {
    openFor: (seat: SeatName): StatusEpisodeSnapshot | undefined => entries.get(seat),
    set: (seat: SeatName, record: StatusEpisodeSnapshot): void => {
      entries.set(seat, record);
    },
    remove: (seat: SeatName): void => {
      entries.delete(seat);
    },
  };
}
