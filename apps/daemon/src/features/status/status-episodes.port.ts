import type { SeatName } from "#kernel/seat-name.ts";

export interface StatusEpisodesPort {
  openFor(seat: SeatName): { readonly label: string | undefined; readonly startedAt: number } | undefined;
}
