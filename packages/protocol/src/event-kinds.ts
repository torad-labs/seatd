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
  spawned: "spawned",
  activity: "activity",
  silent: "silent",
  resumed: "resumed",
} as const;

export type SeatEventKind = (typeof SEAT_EVENT_KIND)[keyof typeof SEAT_EVENT_KIND];

export type ScopedEventKind = "spawned" | "activity" | "output" | "exit" | "diverged";

export type ScopedEventIo = "pty" | "pipe";

export type ScopedEventActivity = "working" | "idle" | "waiting" | "dead";

/** What the daemon assessed a seat to be doing, `unknown` included, which `activity` reports as `working`. */
export type ScopedAssessedActivity = ScopedEventActivity | "unknown";
