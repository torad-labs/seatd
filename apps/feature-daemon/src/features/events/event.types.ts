import type { ActivityState } from "#kernel/activity-record.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** The legacy's screenful: 80 by 24 (`events/SeatEventBus.kt:28-30`). */
const SCREEN_COLUMNS = 80;
const SCREEN_ROWS = 24;
const REPLAY_SCREEN_UNITS: number = SCREEN_COLUMNS * SCREEN_ROWS;
/** The replay budget is sixteen screenfuls. */
const REPLAY_SCREENFULS = 16;

/**
 * How a seat ended, in the events feature's own words (`events/SeatEvent.kt:24-29`). `end`, `pid`
 * and `labels` are what a detailed subscriber hears (17-evaluation-layer.md section 4); the rest of
 * the daemon's observers read only the exit code and signal.
 */
export interface SeatExitNotice {
  readonly code: number | undefined;
  readonly signal: string | undefined;
  /** The winning stamp's end, in the `end_reason` spelling; undefined for a generation with no episode. */
  readonly end: string | undefined;
  /** The process id of the generation that exited; undefined for one that never had a process. */
  readonly pid: number | undefined;
  /** The labels its spawn stamped, `{}` when it gave none. */
  readonly labels: LabelMap;
}

/** What a scoped subscriber learns when a seat launches its process. */
export interface SeatSpawnedNotice {
  readonly pid: number | undefined;
  readonly group: string | undefined;
  readonly isPipe: boolean;
  /**
   * Who asked for the launch, as `formatPrincipal` spells it; a requester filter matches it. Null when this daemon took
   * the process over and does not know who launched it, and absent when no one said.
   */
  readonly requester?: string | null | undefined;
}

/** What a reading of a seat's activity assessed, where the word it reports does not say. */
export interface ActivityAssessmentOptions {
  readonly assessed?: ActivityState;
}

/** The kinds a scoped subscriber may narrow its stream to; `diverged` is always sent. */
export type ScopedWantedKind = "spawned" | "activity" | "exit" | "output";

export type ScopedEventActivity = "working" | "idle" | "waiting" | "dead";

/** What a pipe seat's child is replaced with, under the same generation: the new leader's pid. */
export interface SeatReplacedNotice {
  readonly pid: number;
}

/**
 * What a group-scoped or daemon-wide subscriber receives (`subscribe-events`).
 * Carries no PTY output bytes so secrets cannot leak over the push stream.
 */
export type ScopedSeatEvent =
  | {
      readonly kind: "spawned";
      readonly seat: SeatName;
      readonly seq: number;
      readonly pid: number | undefined;
      readonly group: string | undefined;
      readonly requester: string | null | undefined;
      readonly isPipe: boolean;
      readonly activity: ScopedEventActivity;
    }
  | {
      readonly kind: "activity";
      readonly seat: SeatName;
      readonly seq: number;
      readonly activity: ScopedEventActivity;
      /** What the reading assessed, `unknown` included; `activity` says `working` for it. */
      readonly assessed: ActivityState;
      readonly group: string | undefined;
      readonly requester: string | null | undefined;
      readonly pid: number | undefined;
      readonly isPipe: boolean | undefined;
    }
  | {
      readonly kind: "output";
      readonly seat: SeatName;
      readonly seq: number;
      readonly activity: ScopedEventActivity;
      readonly group: string | undefined;
      readonly requester: string | null | undefined;
      readonly pid: number | undefined;
      readonly isPipe: boolean | undefined;
    }
  | {
      readonly kind: "exit";
      readonly seat: SeatName;
      readonly seq: number;
      readonly exit: SeatExitNotice;
      readonly group: string | undefined;
      readonly requester: string | null | undefined;
      readonly pid: number | undefined;
      readonly isPipe: boolean | undefined;
      readonly activity: "dead";
    }
  | {
      readonly kind: "diverged";
      readonly seat: SeatName;
      readonly seq: number;
      readonly activity: ScopedEventActivity;
      readonly group: string | undefined;
      readonly requester: string | null | undefined;
      readonly pid: number | undefined;
      readonly isPipe: boolean | undefined;
    };

/**
 * What an observer receives. These are the daemon's own shapes, not wire frames: the server layer
 * encodes them, and only there does a hash become hex or an exit become `exitCode` and `signal`
 * (09-wire-protocol.md, requests, replies and events).
 *
 * `output` carries the chunk the PTY delivered, as bytes. One event object is built per chunk and
 * every observer receives that same object, so a fan-out to 64 observers allocates once
 * (10-hot-path-and-performance.md, encode once per chunk).
 */
export type SeatEvent =
  | { readonly kind: "activity"; readonly seat: SeatName }
  | { readonly kind: "output"; readonly seat: SeatName; readonly bytes: Uint8Array }
  | { readonly kind: "screenHashChange"; readonly seat: SeatName; readonly hash: number }
  | { readonly kind: "exit"; readonly seat: SeatName; readonly exit: SeatExitNotice }
  /**
   * This observer's queued output was dropped, so what it holds is no longer the seat's screen. The
   * client repaints with `readScreen` (the `attach-event-diverged` capability,
   * `server/SocketServer.kt:520-524`).
   */
  | { readonly kind: "diverged"; readonly seat: SeatName };

/** What one observer did with an event: took it, or is too far behind to take any more. */
export type DeliveryOutcome = "queued" | "overflow";

export interface EventLimits {
  /**
   * Observers on one seat, 64 in the legacy (`events/SeatEventBus.kt:65`); and the daemon's scoped subscribers that
   * take output events, whose fan-out is most of what a subscriber costs.
   */
  readonly maxObserversPerSeat: number;
  /** The daemon's scoped subscribers that leave output out, counted apart from those that take it. */
  readonly maxOutputFreeScopedObservers: number;
  /** The replay ring's payload budget, in output bytes: a hard bound, trimming included. */
  readonly replayBytes: number;
  /** The replay ring's object budget, in events (`events/SeatEventBus.kt:58`). */
  readonly replayEvents: number;
  /**
   * How many exited seats keep their terminal event for an observer that arrives after they are
   * gone. The legacy retains 256 (`events/SeatEventBus.kt:134`).
   */
  readonly maxRetainedExits: number;
}

/**
 * The legacy numbers, as the daemon runs them until `daemon-config.ts` supplies its own.
 *
 * The replay budget is sixteen screenfuls: 30,720 in the legacy's UTF-16 code units of decoded text
 * (`events/SeatEventBus.kt:32-40`), counted here in UTF-8 BYTES because the port never decodes a
 * chunk (10-hot-path-and-performance.md, bytes stay bytes). For ASCII the two counts are equal; for
 * multi-byte text the byte count is the larger, so this budget retains fewer characters than the
 * legacy's but never more memory, which is the bound that matters. Over-budget trims the oldest
 * output's leading bytes to the remaining budget with the cut on a UTF-8 boundary, so the budget
 * holds however large one chunk is.
 */
export const DEFAULT_EVENT_LIMITS: EventLimits = {
  maxObserversPerSeat: 64,
  maxOutputFreeScopedObservers: 256,
  replayBytes: REPLAY_SCREENFULS * REPLAY_SCREEN_UNITS,
  replayEvents: 4096,
  maxRetainedExits: 256,
};

/** The seat already has as many observers as it may have (`server/SocketServer.kt:1219-1223`). */
export interface ObserverCapReached {
  readonly kind: "observerCapReached";
  readonly seat: SeatName;
  readonly limit: number;
}

/** The daemon already has as many scoped event subscribers as it may have. */
export interface ScopedObserverCapReached {
  readonly kind: "scopedObserverCapReached";
  readonly limit: number;
  /** Whether the full count is of subscribers that take output, or of those that leave it out. */
  readonly isOutputTaker: boolean;
}

export interface RingEntry {
  readonly event: SeatEvent;
  readonly bytes: number;
}

/** What a channel keeps for a late observer: its events, oldest first, and the output bytes they hold. */
export interface ReplayRing {
  ring: RingEntry[];
  ringBytes: number;
}

export interface EventSubscription {
  unsubscribe(): void;
}
