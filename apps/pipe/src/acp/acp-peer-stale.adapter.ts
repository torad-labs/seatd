import { codeOf } from "@seatd/protocol/thrown-error";
import { ownedPeerSocketIdentity, reapStalePeerPaths } from "../adapters/host-files/peer-files.adapter.ts";

const CONNECT_PROBE_TIMEOUT_MS = 500;

/** A successful connect, timeout, or ambiguous error leaves the socket alone; only ECONNREFUSED establishes staleness. */
function connectIsRefused(path: string): Promise<boolean> {
  const refused = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => refused.resolve(false), CONNECT_PROBE_TIMEOUT_MS);
  void Bun.connect({
    unix: path,
    socket: {
      data(): void {
        // The probe does not speak the peer protocol.
      },
    },
  }).then(
    (socket: Bun.Socket): void => {
      socket.terminate();
      refused.resolve(false);
    },
    (error: unknown): void => refused.resolve(codeOf(error) === "ECONNREFUSED"),
  );
  return refused.promise.finally(() => clearTimeout(timer));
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
