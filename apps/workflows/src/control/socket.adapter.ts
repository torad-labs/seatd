import type { ProcessIdentity } from "@seatd/host/process-facts.port";
import type { InspectPeer } from "@seatd/host/socket-peer.port";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import {
  AUTH_DEADLINE_MS,
  FRAME_HEADER_BYTES,
  MAX_FRAME_BYTES,
  MAX_UNAUTHENTICATED_CONNECTIONS,
} from "@seatd/protocol/limits";
import { removeSocket, sealSocket } from "../adapters/host-files/workflow-files.adapter.ts";
import { controlInspector } from "../composition/platform.ts";
import { requireWorkflowPeer } from "./authority.adapter.ts";
import { MAX_REQUEST_BYTES, MessageReader, messageFrames } from "./workflow-frames.policy.ts";

type Respond = (request: JsonValue, authenticated: () => AbortSignal) => Promise<unknown>;
const CLIENT_DEADLINE = 30_000;

function capturePeer(socket: Bun.Socket, inspect: InspectPeer): () => ProcessIdentity {
  if (!("fd" in socket) || typeof socket.fd !== "number") {
    return () => {
      throw new Error("Cannot identify the control socket peer");
    };
  }
  const { fd } = socket;
  const original = inspect(fd);
  return () => {
    const current = inspect(fd, original);
    if (
      original.kind !== "live" ||
      current.kind !== "live" ||
      current.identity.pid !== original.identity.pid ||
      current.identity.start !== original.identity.start ||
      current.version !== original.version
    ) {
      throw new Error("Control requires a live, identifiable socket peer");
    }
    return current.identity;
  };
}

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
  authorize(): Promise<void>;
}

async function replyTo(
  socket: Bun.Socket,
  peer: ControlPeer,
  options: { respond: Respond; request: JsonValue },
): Promise<void> {
  try {
    await peer.authorize();
    peer.closed.signal.throwIfAborted();
    const reply = await options.respond(options.request, () => {
      clearTimeout(peer.deadline);
      if (!peer.closed.signal.aborted) {
        peer.deadline = setTimeout(() => socket.terminate(), CLIENT_DEADLINE);
      }
      return peer.closed.signal;
    });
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
): Bun.SocketHandler<undefined> {
  const inspect = controlInspector();
  return {
    open(socket: Bun.Socket): void {
      if (peers.size >= MAX_UNAUTHENTICATED_CONNECTIONS) {
        socket.terminate();
        return;
      }
      const identity = capturePeer(socket, inspect);
      const peer = Object.assign(new Peer(), {
        async authorize(): Promise<void> {
          const { pid, start } = identity();
          await requireWorkflowPeer(root, { pid, start });
          identity();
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
  peer.pending = messageFrames(request);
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
