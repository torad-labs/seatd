/*
 * The watchdog's limit as a service manager hands it to the process, `WATCHDOG_USEC` in microseconds, and the beat
 * below it (.dev/plans/macos-support, milestone 12). systemd sets the variable for a unit with `WatchdogSec=`; on
 * macOS the launchd job's plist carries it, so the daemon reads one setting on both. Pure: the adapters decide when
 * the variable applies to this process, and pass its raw value here.
 */

/** A beat at a third of the limit, systemd's own advice, leaves two beats' room on a loaded host. */
const HEARTBEAT_DIVISOR = 3;
const MIN_HEARTBEAT_INTERVAL_MS = 100;
/** The longest delay a timer takes: 2^31-1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MICROSECONDS_PER_MILLISECOND = 1000;
const DECIMAL_DIGITS = /^[0-9]+$/u;

/** An armed watchdog: how long the manager lets the process go between beats, and how often to beat. */
export interface WatchdogLimit {
  readonly limitMs: number;
  readonly intervalMs: number;
}

/**
 * The watchdog `WATCHDOG_USEC`'s raw value arms, or undefined when it arms none: missing, blank, zero, or anything
 * but a whole decimal number of microseconds. Surrounding blanks are ignored. The beat is a third of the limit,
 * truncated to the millisecond, and never under 100 ms or past the longest timer.
 */
export function watchdogLimitOf(raw: string | undefined): WatchdogLimit | undefined {
  const trimmed = raw?.trim() ?? "";
  if (!DECIMAL_DIGITS.test(trimmed)) {
    return undefined;
  }
  const microseconds = Number(trimmed);
  if (!(microseconds > 0)) {
    return undefined;
  }
  const share = Math.floor(microseconds / MICROSECONDS_PER_MILLISECOND / HEARTBEAT_DIVISOR);
  return {
    limitMs: microseconds / MICROSECONDS_PER_MILLISECOND,
    intervalMs: Math.min(Math.max(share, MIN_HEARTBEAT_INTERVAL_MS), MAX_TIMER_DELAY_MS),
  };
}
