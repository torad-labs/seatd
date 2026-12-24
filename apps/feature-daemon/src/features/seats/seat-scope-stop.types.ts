/** How often, and how far apart, a failed scope stop is retried. Defaults live in `daemon-environment.ts`. */
export interface ScopeStopLimits {
  readonly attemptLimit: number;
  readonly retryDelayMs: number;
}

/**
 * How far the stop of a seat's scope got. `isScopeStopOutdated` is whether the seat's program was replaced since the
 * stop yet to answer was asked: that answer says nothing of the program the seat has now, so the stop starts over.
 */
export interface ScopeStopProgress {
  readonly scopeStopAttempts: number;
  readonly isScopeStopOutdated: boolean;
  readonly scopeStops: ScopeStopLimits;
}
