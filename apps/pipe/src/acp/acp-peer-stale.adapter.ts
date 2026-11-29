import { ownedPeerSocketIdentity, reapStalePeerPaths } from "../adapters/host-files/peer-files.adapter.ts";

/** A successful connect or an ambiguous error leaves the socket alone; only ECONNREFUSED establishes staleness. */
function connectIsRefused(path: string): Promise<boolean> {
  return Bun.connect({
    unix: path,
    socket: {
      open(socket: Bun.Socket): void {
        socket.unref();
        socket.end();
      },
      data(): void {
        // The probe does not speak the peer protocol.
      },
    },
  }).then(
    () => false,
    (error: unknown) => error instanceof Error && "code" in error && error.code === "ECONNREFUSED",
  );
}

/** The socket folder has already passed its no-follow, ownership and mode checks. */
function reapExistingPeerSocket(path: string, keyPath: string): Promise<void> | undefined {
  const identity = ownedPeerSocketIdentity(path);
  if (identity === undefined) {
    return undefined;
  }
  return connectIsRefused(path).then((isRefused: boolean): void => {
    if (!isRefused) {
      throw new Error("peer socket path is in use");
    }
    reapStalePeerPaths(path, { keyPath, identity });
  });
}

export { reapExistingPeerSocket };
