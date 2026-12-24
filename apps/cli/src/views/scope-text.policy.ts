import type { ScopedSeat } from "@seatd/protocol/changed-scope";

/** What follows a running seat's state: that its program moved out of the seat's scope into another, or nothing. */
export function scopeText(seat: ScopedSeat): ", changed scope" | "" {
  if (seat.hasChangedScope === true) {
    return ", changed scope";
  }
  return "";
}
