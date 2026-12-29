import { unlinkSync } from "node:fs";
import type { HeldPathLease, PathLease } from "@seatd/host/path-lease.port";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { AUTH_DEADLINE_MS, MAX_UNAUTHENTICATED_CONNECTIONS } from "@seatd/protocol/limits";
import type { ActionReply } from "../../actions/action-server.port.ts";
import { privateFolderRefusalSync } from "./private-record.adapter.ts";
import { bindPrivateSocket, checkSocketPath, ownedIdentity } from "./private-socket.adapter.ts";

interface Peer {
  readonly decoder: FrameDecoder;
  readonly deadline: ReturnType<typeof setTimeout>;
  pending?: Uint8Array;
}
interface SocketOptions {
  readonly lease: PathLease;
  receive(value: JsonValue): ActionReply | { granted: string };
  fault(error: unknown): void;
}
// One request and one reply per connection. A dropped reply never causes
// a second write. Look up the receipt from a fresh connection or the daemon.
function handlers(peers: Map<Bun.Socket, Peer>, options: SocketOptions): Bun.SocketHandler<undefined> {
  function close(socket: Bun.Socket): void {
    clearTimeout(peers.get(socket)?.deadline);
    peers.delete(socket);
  }
  function drain(socket: Bun.Socket): void {
    const peer = peers.get(socket);
    if (peer?.pending === undefined) {
      return;
    }
    const sent = socket.write(peer.pending);
    if (sent < 0) {
      socket.terminate();
    } else if (sent < peer.pending.length) {
      peer.pending = peer.pending.subarray(sent);
    } else {
      close(socket);
      socket.end();
    }
  }
  return {
    open(socket: Bun.Socket): void {
      if (peers.size >= MAX_UNAUTHENTICATED_CONNECTIONS) {
        socket.terminate();
        return;
      }
      peers.set(socket, {
        decoder: new FrameDecoder({ maxFramesPerPush: 1 }),
        deadline: setTimeout(() => socket.terminate(), AUTH_DEADLINE_MS),
      });
    },
    close,
    drain,
    error(socket: Bun.Socket, error: Error): void {
      close(socket);
      socket.terminate();
      options.fault(error);
    },
    data(socket: Bun.Socket, chunk: Uint8Array): void {
      const peer = peers.get(socket);
      if (peer === undefined || peer.pending !== undefined) {
        socket.terminate();
        return;
      }
      const result = peer.decoder.push(chunk);
      const [frame] = result.frames;
      if (frame === undefined) {
        return;
      }
      if (result.hasHitFrameCap || frame.kind !== "payload") {
        socket.terminate();
        return;
      }
      try {
        const reply = options.receive(frame.payload);
        const encoded = encodeFrame({ ...reply });
        if (!encoded.ok) {
          socket.terminate();
          return;
        }
        peer.pending = encoded.value;
        drain(socket);
      } catch (error) {
        socket.terminate();
        options.fault(error);
      }
    },
  };
}
const SOCKET_NAME = "actions.sock";
function openActionSocket(directory: string, options: SocketOptions): { path: string; close(): void } {
  if (privateFolderRefusalSync(directory) !== undefined) {
    throw new Error("private socket directory required");
  }
  const writer = `${directory}/writer`;
  let held = options.lease.take(writer);
  if (!held.ok && held.error.reason === "absent") {
    held = options.lease.begin(writer);
  }
  if (!held.ok) {
    throw new Error(held.error.detail);
  }
  try {
    return bind(directory, options, held.value);
  } catch (error) {
    held.value.release();
    throw error;
  }
}
function bind(
  directory: string,
  options: SocketOptions,
  lease: HeldPathLease,
): { path: string; close(): void } {
  const path = `${directory}/${SOCKET_NAME}`;
  checkSocketPath(path);
  // The host drops the writer lease even on SIGKILL. Only its next holder
  // may unlink a socket left by the previous writer in this private directory.
  if (ownedIdentity(path, "socket") !== undefined) {
    unlinkSync(path);
  }
  const peers = new Map<Bun.Socket, Peer>();
  const bound = bindPrivateSocket({ directory, name: SOCKET_NAME }, handlers(peers, options));
  return {
    path,
    close(): void {
      try {
        bound.stop();
        for (const socket of peers.keys()) {
          socket.terminate();
        }
        bound.unlink();
      } finally {
        lease.release();
      }
    },
  };
}

export { openActionSocket };
