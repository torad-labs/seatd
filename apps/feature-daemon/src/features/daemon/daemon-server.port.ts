import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Result } from "#kernel/result.ts";
import type { VerbsInFlight } from "./daemon.types.ts";

export interface ListenFailure {
  readonly reason: string;
}

/**
 * The daemon's hold on the server that answers clients. The server layer implements it over its
 * socket listener and its verb dispatch.
 */
export interface DaemonServer {
  /** Binds the socket path and starts accepting connections. Runs only while the lease is held. */
  listen(socketPath: AbsolutePath): Promise<Result<void, ListenFailure>>;
  /** The current host token is published and the seat inventory has been recovered. */
  startPrograms?(): void;
  /** Every verb but `quiesce` now answers `BACKEND_DENIED` (`server/Dispatch.kt:1652-1660`). */
  refuseVerbs(): void;
  /** Resolves once no verb but the quiesce that asked is in flight (`server/Dispatch.kt:1355-1374`). */
  inFlightSettled(): Promise<void>;
  /** The verbs in flight now, and every verb that has entered, which the watch on the main loop names when it is late. */
  verbsInFlight(): VerbsInFlight;
  /** Spawns are refused from now on, so no seat starts after the drain began (`server/Dispatch.kt:488-500`). */
  closeAdmission(): void;
  /**
   * Stops accepting and closes the connections. Resolves within the shutdown deadline even when a
   * client holds its socket open (`server/SocketServer.kt:1842-1887`). A rejection is logged and the
   * shutdown goes on, as the legacy does (`Main.kt:137-144`): the run is already marked graceful.
   */
  close(): Promise<void>;
}
