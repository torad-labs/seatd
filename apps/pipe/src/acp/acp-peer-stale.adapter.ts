import { ownedPeerSocketIdentity, reapStalePeerPaths } from "../adapters/host-files/peer-files.adapter.ts";

const CONNECT_PROBE_TIMEOUT_MS = 500;

/** A successful connect, timeout, or ambiguous error leaves the socket alone; only ECONNREFUSED establishes staleness. */
function connectIsRefused(path: string, timeoutMs: number = CONNECT_PROBE_TIMEOUT_MS): Promise<boolean> {
  const settled = Promise.withResolvers<boolean>();
  let isFinished = false;
  let connection: Bun.Socket | undefined;
  const finish = (isRefused: boolean): void => {
    if (isFinished) {
      return;
    }
    isFinished = true;
    clearTimeout(timer);
    settled.resolve(isRefused);
  };
  const timer = setTimeout(() => {
    connection?.terminate();
    finish(false);
  }, timeoutMs);
  void Bun.connect({
    unix: path,
    socket: {
      open(socket: Bun.Socket): void {
        connection = socket;
        socket.unref();
        if (isFinished) {
          socket.terminate();
          return;
        }
        socket.end();
        finish(false);
      },
      data(): void {
        // The probe does not speak the peer protocol.
      },
    },
  }).then(
    (socket: Bun.Socket): void => {
      connection = socket;
      if (isFinished) {
        socket.terminate();
      }
      finish(false);
    },
    (error: unknown): void => {
      const isRefused = error instanceof Error && "code" in error && error.code === "ECONNREFUSED";
      finish(isRefused);
    },
  );
  return settled.promise;
}

/** The socket folder has already passed its no-follow, ownership and mode checks. */
function reapExistingPeerSocket(
  path: string,
  keyPath: string,
  options?: { readonly probeTimeoutMs?: number },
): Promise<void> | undefined {
  const identity = ownedPeerSocketIdentity(path);
  if (identity === undefined) {
    return undefined;
  }
  return connectIsRefused(path, options?.probeTimeoutMs).then((isRefused: boolean): void => {
    if (!isRefused) {
      throw new Error("peer socket path is in use");
    }
    reapStalePeerPaths(path, { keyPath, identity });
  });
}

export { reapExistingPeerSocket };
