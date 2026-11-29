import type { Result } from "./result.ts";

/*
 * The service manager that runs this process, if one does (.dev/plans/macos-support, milestone 05): systemd on Linux,
 * launchd on macOS (milestone 12). The daemon and the holder tell it they are ready, that they are alive, and that
 * they are stopping, through one contract; its suite is host-service.contract.ts.
 */

/** A notification the manager did not take: its socket is unavailable, or its queue stayed full past the budget. */
export interface NotifyFailure {
  readonly reason: string;
}

/**
 * What runs this process, known from its environment alone: whether a manager starts it again when it ends, and the
 * names of the manager's own variables in its environment, which nothing this process starts may inherit.
 */
export interface ServiceManager {
  readonly isManaged: boolean;
  readonly ownVariables: readonly string[];
}

/** Every call is safe to make when no manager runs this process: it answers ok and tells nobody. */
export interface HostService extends ServiceManager {
  /** Tells the manager this process is ready. It reaches the manager once, however often it is called. */
  ready(): Promise<Result<void, NotifyFailure>>;
  /** Tells the manager the stop it is about to see is a shutdown. The caller says what a failure means. */
  stopping(): Promise<Result<void, NotifyFailure>>;
  /** How often to beat, in ms, below the manager's limit, or undefined when no watchdog is armed. */
  watchdogInterval(): number | undefined;
  /** How long the manager lets the process go between beats, in ms, or undefined when no watchdog is armed. */
  watchdogLimit(): number | undefined;
  /** One beat: the process is alive. */
  heartbeat(): Promise<Result<void, NotifyFailure>>;
}
