import type { HostService, NotifyFailure, ServiceManager } from "../host-service.port.ts";
import { type AlarmWatchdog, createAlarmWatchdog } from "../posix/alarm-watchdog.ts";
import { ok, type Result } from "../result.ts";
import { watchdogLimitOf } from "../watchdog-limit.ts";
import { alarm } from "./libsystem.ts";

/*
 * launchd as the host's service manager (.dev/plans/macos-support, milestone 12), for the daemon and the holder alike.
 * launchd has no readiness protocol and no watchdog: a job is up once it is started, and launchd notices only that it
 * exited, which `KeepAlive` answers by starting it again. So readiness tells nobody, and the watchdog is the process's
 * own kernel alarm (posix/alarm-watchdog.ts), armed at the limit the plist hands it in `WATCHDOG_USEC`, as systemd's
 * unit does: readiness arms it, as systemd starts a unit's watchdog once its start is complete, each beat arms it
 * again, and the stop disarms it, so a stop that takes its time is not cut at the limit. A main thread that stops
 * beating is ended by SIGALRM, and launchd starts the job again (measured on macOS 15.6: `last terminating signal =
 * Alarm clock: 14`, a new start 10 s after the last, the default throttle).
 *
 * A job is managed when `XPC_SERVICE_NAME`, which launchd sets to the job's label, is this program's label: a process
 * started by hand from Terminal inherits Terminal's own value, so the variable being set says nothing.
 */

/** The variables launchd sets in a job's environment (read from a loaded agent on macOS 15.6), and the plist's limit. */
const LAUNCHD_VARIABLES: readonly string[] = ["XPC_SERVICE_NAME", "XPC_FLAGS", "WATCHDOG_USEC"];

/** What the adapter reads: the job's environment as launchd set it, and the label the job is loaded under. */
export interface LaunchdStart {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** `ai.torad.seatd` for the daemon, `ai.torad.seatd-holder` for the holder. */
  readonly label: string;
  /** The kernel's alarm(2); absent, libSystem's. A test gives one that records each call before it makes it. */
  alarm?(seconds: number): number;
}

/** Whether launchd runs this process as the job `label`, and launchd's variables. */
export function launchdManagerOf(
  env: Readonly<Record<string, string | undefined>>,
  label: string,
): ServiceManager {
  return { isManaged: env.XPC_SERVICE_NAME === label, ownVariables: LAUNCHD_VARIABLES };
}

/**
 * launchd's side of HostService. Outside the job, or with no `WATCHDOG_USEC`, nothing is armed and every call answers
 * ok; nothing here can fail, since no message leaves the process.
 */
export function createLaunchdService(start: LaunchdStart): HostService {
  const launchd = launchdManagerOf(start.env, start.label);
  let limit: ReturnType<typeof watchdogLimitOf>;
  if (launchd.isManaged) {
    limit = watchdogLimitOf(start.env.WATCHDOG_USEC);
  }
  const kernelAlarm = (seconds: number): number => start.alarm?.(seconds) ?? alarm(seconds);
  let watchdog: AlarmWatchdog | undefined;
  let isReady = false;
  const armed = (): AlarmWatchdog | undefined => {
    if (limit !== undefined) {
      watchdog ??= createAlarmWatchdog({ alarm: kernelAlarm, limitMs: limit.limitMs });
    }
    return watchdog;
  };
  const done = (): Promise<Result<void, NotifyFailure>> => Promise.resolve(ok());
  return {
    ...launchd,
    ready: (): Promise<Result<void, NotifyFailure>> => {
      if (!isReady) {
        isReady = true;
        armed()?.beat();
      }
      return done();
    },
    heartbeat: (): Promise<Result<void, NotifyFailure>> => {
      armed()?.beat();
      return done();
    },
    stopping: (): Promise<Result<void, NotifyFailure>> => {
      armed()?.disarm();
      return done();
    },
    watchdogInterval: (): number | undefined => limit?.intervalMs,
    watchdogLimit: (): number | undefined => limit?.limitMs,
  };
}
