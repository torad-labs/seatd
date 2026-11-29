import type { DaemonLifecycleEvent, DaemonState, DaemonTransition } from "./daemon.types.ts";

/**
 * What the parts of the daemon service ask of the lifecycle they serve: where it stands, an event to
 * feed it, and a place for work nobody awaits to fail into.
 */
export interface DaemonCore {
  state(): DaemonState;
  /** Feeds the machine an event. Its effects run after the current synchronous work, in order. */
  dispatch(event: DaemonLifecycleEvent): DaemonTransition;
  /** A bug or broken infrastructure in any effect crashes the daemon, as an uncaught error does. */
  crash(error: unknown): void;
  /** Starts work nobody awaits. A rejection crashes the daemon, as `crash` does. */
  inBackground(work: Promise<void>): void;
}
