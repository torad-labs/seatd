/*
 * Liveness without a manager's watchdog (.dev/plans/macos-support, milestone 12). launchd notices only that a job
 * exited, so a process whose main thread hangs would stay hung. Each beat asks the kernel for SIGALRM at the limit,
 * replacing the one it asked for before; when the main thread stops beating nothing replaces it, the kernel delivers
 * SIGALRM, whose default action ends the process, and the manager starts it again. One C call, `alarm(2)`, with no
 * thread and no timer of the runtime's, which a hung event loop would hang too. The alarm is the process's, one per
 * process, so a process keeps one watchdog. A child does not inherit it: a forked or spawned child starts with none
 * (measured on macOS 15.6 with Bun.spawn, milestone 12's canary).
 *
 * The file names no library: the caller gives it `alarm`, macOS's from darwin/libsystem.ts. Linux does not use it,
 * since systemd's own watchdog does this there, and two watchdogs with one limit would race.
 */

const MILLISECONDS_PER_SECOND = 1000;
/** The longest alarm macOS takes: setitimer refuses more than 10^8 seconds, and alarm(3) is built on it. */
const MAX_ALARM_SECONDS = 100_000_000;

/** The process's alarm, as a manager's watchdog. */
export interface AlarmWatchdog {
  /** Asks for SIGALRM at the limit from now, in place of the alarm asked for before. After `disarm`, nothing. */
  beat(): void;
  /** Cancels the alarm for good, so a stop that takes its time is not cut at the limit; later beats arm nothing. */
  disarm(): void;
}

export interface AlarmWatchdogOptions {
  /** The kernel's `alarm(2)`: SIGALRM in `seconds`, replacing the pending alarm, or none with 0. */
  alarm(seconds: number): number;
  /** The limit, in ms. The kernel counts whole seconds, so it is rounded up, and is never under one second. */
  readonly limitMs: number;
}

/** The seconds an alarm for `limitMs` asks for: rounded up, at least 1, at most what the kernel takes. */
export function alarmSecondsOf(limitMs: number): number {
  return Math.min(Math.max(1, Math.ceil(limitMs / MILLISECONDS_PER_SECOND)), MAX_ALARM_SECONDS);
}

export function createAlarmWatchdog(options: AlarmWatchdogOptions): AlarmWatchdog {
  const seconds = alarmSecondsOf(options.limitMs);
  let isDisarmed = false;
  return {
    beat: (): void => {
      if (!isDisarmed) {
        options.alarm(seconds);
      }
    },
    disarm: (): void => {
      isDisarmed = true;
      options.alarm(0);
    },
  };
}
