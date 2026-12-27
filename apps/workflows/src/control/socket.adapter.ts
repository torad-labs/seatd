import { capturePeer } from "@seatd/host/control-peer";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import {
  AUTH_DEADLINE_MS,
  FRAME_HEADER_BYTES,
  MAX_FRAME_BYTES,
  PROGRAM_PREFACE,
  MAX_UNAUTHENTICATED_CONNECTIONS,
} from "@seatd/protocol/limits";
import { removeSocket, sealSocket } from "../adapters/host-files/workflow-files.adapter.ts";
import { controlInspector } from "../composition/platform.ts";
import { type OwnerMatch, requireWorkflowPeer } from "./authority.adapter.ts";
import { MAX_REQUEST_BYTES, MessageReader, messageFrames } from "./workflow-frames.policy.ts";

type Respond = (
  request: JsonValue,
  authenticated: () => AbortSignal,
  matches: OwnerMatch,
) => Promise<unknown>;
const CLIENT_DEADLINE = 30_000;

class Peer {
  readonly closed = new AbortController();
  readonly request = new MessageReader(MAX_REQUEST_BYTES);
  pending = new Uint8Array(0);
  isAnswered: boolean;
  constructor() {
    this.isAnswered = false;
  }
  deadline: ReturnType<typeof setTimeout> | undefined;

  send(socket: Bun.Socket): void {
    if (this.pending.length === 0) {
      return;
    }
    const written = socket.write(this.pending);
    if (written < 0) {
      socket.terminate();
      return;
    }
    this.pending = this.pending.subarray(written);
    if (this.pending.length === 0 && this.isAnswered) {
      socket.end();
    }
  }

  read(bytes: Uint8Array): JsonValue | undefined {
    if (this.isAnswered) {
      throw new Error("malformed workflow exchange");
    }
    const request = this.request.read(bytes);
    this.isAnswered = request !== undefined;
    return request;
  }
}

interface ControlPeer extends Peer {
  authorize(): Promise<OwnerMatch>;
}

async function replyTo(
  socket: Bun.Socket,
  peer: ControlPeer,
  options: { respond: Respond; request: JsonValue },
): Promise<void> {
  try {
    const matches = await peer.authorize();
    peer.closed.signal.throwIfAborted();
    const reply = await options.respond(
      options.request,
      () => {
        clearTimeout(peer.deadline);
        if (!peer.closed.signal.aborted) {
          peer.deadline = setTimeout(() => socket.terminate(), CLIENT_DEADLINE);
        }
        return peer.closed.signal;
      },
      matches,
    );
    peer.pending = messageFrames({ ok: true, reply });
  } catch (error) {
    let message = "workflow request failed";
    if (error instanceof Error) {
      ({ message } = error);
    }
    peer.pending = messageFrames({ ok: false, message });
  }
  if (!peer.closed.signal.aborted) {
    peer.send(socket);
  }
}

function rejectPeer(socket: Bun.Socket, error: unknown): void {
  socket.terminate();
  if (!(error instanceof Error)) {
    throw error;
  }
}

function handlers(
  peers: Map<Bun.Socket, ControlPeer>,
  respond: Respond,
  root: string,
  identities?: WeakMap<Bun.Socket, ReturnType<typeof capturePeer>>,
): Bun.SocketHandler<undefined> {
  const inspect = controlInspector();
  return {
    open(socket: Bun.Socket): void {
      if (peers.size >= MAX_UNAUTHENTICATED_CONNECTIONS) {
        socket.terminate();
        return;
      }
      const identity = identities?.get(socket) ?? capturePeer(socket, inspect);
      const peer = Object.assign(new Peer(), {
        async authorize(): Promise<OwnerMatch> {
          const matches = await requireWorkflowPeer(root, identity());
          identity();
          return matches;
        },
      });
      peer.deadline = setTimeout(() => socket.terminate(), AUTH_DEADLINE_MS);
      peers.set(socket, peer);
    },
    data(socket: Bun.Socket, bytes: Uint8Array): void {
      const peer = peers.get(socket);
      if (peer === undefined) {
        return;
      }
      try {
        const request = peer.read(bytes);
        if (request !== undefined) {
          void replyTo(socket, peer, { request, respond }).catch((error: unknown) =>
            rejectPeer(socket, error),
          );
        }
      } catch (error) {
        rejectPeer(socket, error);
      }
    },
    drain(socket: Bun.Socket): void {
      peers.get(socket)?.send(socket);
    },
    close(socket: Bun.Socket): void {
      const peer = peers.get(socket);
      clearTimeout(peer?.deadline);
      peer?.closed.abort();
      peers.delete(socket);
    },
    error(socket: Bun.Socket): void {
      socket.terminate();
    },
  };
}

function serve(path: string, respond: Respond): Disposable {
  removeSocket(path);
  const sockets = new Map<Bun.Socket, ControlPeer>();
  const root = path.slice(0, path.lastIndexOf("/"));
  const server = Bun.listen({ unix: path, socket: handlers(sockets, respond, root) });
  try {
    sealSocket(path);
  } catch (error) {
    server.stop(true);
    throw error;
  }
  return {
    [Symbol.dispose](): void {
      server.stop(true);
      removeSocket(path);
    },
  };
}

/** Why nothing came back. A coordinator from before requests came in pieces hangs up at the first one. */
function hungUp(sent: number): Error {
  if (sent <= FRAME_HEADER_BYTES + MAX_FRAME_BYTES) {
    return new Error("workflow service disconnected");
  }
  return new Error(
    "workflow service disconnected; a plan this large needs a coordinator of this release, so restart one that was started before the upgrade",
  );
}

async function exchange(path: string, request: unknown): Promise<JsonValue> {
  const peer = new Peer();
  const frames = messageFrames(request);
  if (path.endsWith("/seatd.sock")) {
    peer.pending = new Uint8Array(frames.length + 1);
    peer.pending[0] = PROGRAM_PREFACE;
    peer.pending.set(frames, 1);
  } else {
    peer.pending = frames;
  }
  const sent = peer.pending.length;
  const reader = new MessageReader();
  const answer = Promise.withResolvers<JsonValue>();
  const socket = await Bun.connect({
    unix: path,
    socket: {
      open(s: Bun.Socket): void {
        peer.send(s);
      },
      drain(s: Bun.Socket): void {
        peer.send(s);
      },
      data(_s: Bun.Socket, bytes: Uint8Array): void {
        try {
          const reply = reader.read(bytes);
          if (reply !== undefined) {
            answer.resolve(reply);
          }
        } catch (error) {
          answer.reject(error);
        }
      },
      close(): void {
        answer.reject(hungUp(sent));
      },
      error(_s: Bun.Socket, error: Error): void {
        answer.reject(error);
      },
    },
  }).catch((error: unknown): never => {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ECONNREFUSED")
    ) {
      throw new Error(`Cannot connect to ${path}; start seatd at the same root`);
    }
    throw error;
  });
  const timer = setTimeout(() => answer.reject(new Error("workflow request deadline")), CLIENT_DEADLINE);
  try {
    return await answer.promise;
  } finally {
    clearTimeout(timer);
    socket.terminate();
  }
}

export { exchange, serve };
export type { Respond };

type Handler = Bun.SocketHandler<undefined>;

/** Pin the connector at accept, not after the client has had time to pass its fd.
 * Until a selector arrives the normal Wire-1 authentication limit and deadline apply. */
export function programTransport(root: string): {
  wrap(wire: Handler): Handler;
  bind(respond: Respond): Disposable;
} {
  const identities = new WeakMap<Bun.Socket, ReturnType<typeof capturePeer>>();
  const peers = new Map<Bun.Socket, ControlPeer>();
  const inspect = controlInspector();
  let active: Handler | undefined;
  return {
    bind(respond) {
      active = handlers(peers, respond, root, identities);
      return {
        [Symbol.dispose]() {
          active = undefined;
          for (const [socket, peer] of peers) {
            peer.closed.abort();
            clearTimeout(peer.deadline);
            socket.terminate();
          }
          peers.clear();
        },
      };
    },
    wrap(wire) {
      const selected = new WeakMap<Bun.Socket, Handler>();
      return {
        open(socket) {
          identities.set(socket, capturePeer(socket, inspect));
          wire.open?.(socket);
        },
        data(socket, bytes) {
          let handler = selected.get(socket);
          if (handler === undefined) {
            if (bytes[0] === PROGRAM_PREFACE) {
              wire.close?.(socket, 0);
              if (!active) {
                socket.terminate();
                return;
              }
              handler = active;
              selected.set(socket, handler);
              handler.open?.(socket);
              bytes = bytes.subarray(1);
            } else {
              handler = wire;
              selected.set(socket, handler);
            }
            identities.delete(socket);
          }
          if (bytes.length > 0) {
            handler.data?.(socket, bytes);
          }
        },
        drain(socket) {
          (selected.get(socket) ?? wire).drain?.(socket);
        },
        close(socket, code) {
          (selected.get(socket) ?? wire).close?.(socket, code);
        },
        error(socket, error) {
          (selected.get(socket) ?? wire).error?.(socket, error);
        },
      };
    },
  };
}
