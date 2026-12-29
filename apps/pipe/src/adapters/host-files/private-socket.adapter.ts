import { chmodSync, linkSync, lstatSync, unlinkSync } from "node:fs";
import { SEATED_PLATFORMS, socketPathBytesOf } from "@seatd/host/host-platform";

/*
 * A launcher's own unix sockets (`events.sock`, `stream-v2.sock`, `actions.sock`), each in a folder only this user may
 * enter. The caller proves the folder first.
 */

// The launcher exposes a path usable on every supported host, including macOS's shorter sun_path.
const SOCKET_PATH_BYTES = Math.min(...SEATED_PLATFORMS.map(socketPathBytesOf));
const PRIVATE_SOCKET = 0o600;

interface PrivateSocket {
  /** Stops taking connections. */
  stop(): void;
  /** Removes the socket from its place, unless something else has taken that place since. */
  unlink(): void;
}

/** The file at `path`, if it is of that kind and this user's, told apart from any other that takes its name. */
function ownedIdentity(path: string, kind: "directory" | "socket"): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined || Number(stat.uid) !== process.getuid?.()) {
    return undefined;
  }
  if ((kind === "directory" && stat.isDirectory()) || (kind === "socket" && stat.isSocket())) {
    return `${stat.dev}:${stat.ino}`;
  }
  return undefined;
}

function checkSocketPath(path: string): void {
  if (new TextEncoder().encode(path).byteLength > SOCKET_PATH_BYTES) {
    throw new Error(`the socket path ${path} exceeds ${SOCKET_PATH_BYTES} bytes`);
  }
}

/**
 * Listens on `directory/name`. Bun removes the name it bound on stop, so it is given a private throwaway one, never a
 * public name someone could have replaced by then. link(2) publishes only a sealed socket and never clobbers.
 */
function bindPrivateSocket(
  { directory, name }: { readonly directory: string; readonly name: string },
  socket: Bun.SocketHandler<undefined>,
): PrivateSocket {
  const path = `${directory}/${name}`;
  const staging = `${directory}/.${crypto.randomUUID().slice(0, name.length - 1)}`;
  const listener = Bun.listen({ unix: staging, socket });
  let bound: string | undefined;
  function unlink(): void {
    if (bound !== undefined && ownedIdentity(path, "socket") === bound) {
      unlinkSync(path);
    }
  }
  try {
    bound = ownedIdentity(staging, "socket");
    if (bound === undefined) {
      throw new Error(`${path} did not bind an owned socket`);
    }
    chmodSync(staging, PRIVATE_SOCKET);
    linkSync(staging, path);
    unlinkSync(staging);
  } catch (error) {
    listener.stop();
    unlink();
    throw error;
  }
  return { stop: (): void => listener.stop(), unlink };
}

export type { PrivateSocket };
export { bindPrivateSocket, checkSocketPath, ownedIdentity };
