/**
 * The event-kind strings exactly as they travel, and the one `type` every event frame carries.
 * Kept here so the builder and the reader share one spelling
 * (`server/SocketServer.kt:472-475,480-497`).
 */
export const EVENT_FRAME_TYPE = "event";

export const SEAT_EVENT_KIND = {
  output: "output",
  exit: "exit",
  screenHashChange: "screen-hash-change",
  diverged: "diverged",
} as const;

export type SeatEventKind = (typeof SEAT_EVENT_KIND)[keyof typeof SEAT_EVENT_KIND];
