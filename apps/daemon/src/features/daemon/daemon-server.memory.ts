import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { DaemonServer, ListenFailure } from "./daemon-server.port.ts";
import { createInFlightTracker } from "./in-flight.service.ts";

/** What the server does with its socket: bind it, give it up, and fail or hang on a test's say. */
type SocketBinding = Pick<
  DaemonServerMemory,
  "listen" | "close" | "listeningOn" | "isClosed" | "failListen" | "failClose" | "wedgeClose"
>;

function createSocketBinding(): SocketBinding {
  let socketPath: AbsolutePath | undefined;
  let listenFailure: string | undefined;
  let closeFailure: string | undefined;
  let isServerClosed = false;
  let isCloseWedged = false;

  function listen(path: AbsolutePath): Promise<Result<void, ListenFailure>> {
    if (listenFailure !== undefined) {
      return Promise.resolve(err({ reason: listenFailure }));
    }
    socketPath = path;
    return Promise.resolve(ok());
  }

  function close(): Promise<void> {
    if (isCloseWedged) {
      return new Promise<void>(() => undefined);
    }
    if (closeFailure !== undefined) {
      return Promise.reject(new Error(closeFailure));
    }
    socketPath = undefined;
    isServerClosed = true;
    return Promise.resolve();
  }

  function listeningOn(): AbsolutePath | undefined {
    return socketPath;
  }

  function isClosed(): boolean {
    return isServerClosed;
  }

  function failListen(reason: string): void {
    listenFailure = reason;
  }

  function failClose(reason: string): void {
    closeFailure = reason;
  }

  function wedgeClose(): void {
    isCloseWedged = true;
  }

  return { listen, close, listeningOn, isClosed, failListen, failClose, wedgeClose };
}

/**
 * A server with no socket. A test starts verbs on it by hand and finishes them, and can make it
 * refuse to bind, fail to close, or never finish closing.
 */
export interface DaemonServerMemory extends DaemonServer {
  /** Starts one verb, `status` unless another is named. The returned function finishes it. */
  beginVerb(verb?: string): () => void;
  listeningOn(): AbsolutePath | undefined;
  isRefusingVerbs(): boolean;
  isAdmittingSpawns(): boolean;
  isClosed(): boolean;
  failListen(reason: string): void;
  /** Makes `close` reject with this reason. */
  failClose(reason: string): void;
  wedgeClose(): void;
}

export function createDaemonServerMemory(): DaemonServerMemory {
  let isRefusing = false;
  let isAdmitting = true;
  const verbs = createInFlightTracker();
  const binding = createSocketBinding();

  function refuseVerbs(): void {
    isRefusing = true;
  }

  function closeAdmission(): void {
    isAdmitting = false;
  }

  function isRefusingVerbs(): boolean {
    return isRefusing;
  }

  function isAdmittingSpawns(): boolean {
    return isAdmitting;
  }

  return {
    ...binding,
    refuseVerbs,
    inFlightSettled: verbs.settled,
    verbsInFlight: verbs.verbs,
    closeAdmission,
    beginVerb: (verb = "status"): (() => void) => verbs.enter(verb),
    isRefusingVerbs,
    isAdmittingSpawns,
  };
}
