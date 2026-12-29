import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusEpisodeSnapshot } from "./status.types.ts";

export interface StatusEpisodesPort {
  openFor(seat: SeatName): StatusEpisodeSnapshot | undefined;
}
