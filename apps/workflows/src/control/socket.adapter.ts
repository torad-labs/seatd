import { exchangeWorkflowFrame } from "@seatd/client/workflow-exchange";
import {
  MAX_WORKFLOW_REQUEST_BYTES as MAX_REQUEST_BYTES,
  WorkflowMessageReader as MessageReader,
  encodeWorkflowMessage as messageFrames,
} from "@seatd/client/workflow-frames";
import { capturePeer } from "@seatd/host/control-peer";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { AUTH_DEADLINE_MS, MAX_UNAUTHENTICATED_CONNECTIONS } from "@seatd/protocol/limits";
import { removeSocket, sealSocket } from "../adapters/host-files/workflow-files.adapter.ts";
import { controlInspector } from "../composition/platform.ts";
import { type OwnerMatch, requireWorkflowPeer } from "./authority.adapter.ts";

type Respond = (
  request: JsonValue,
  authenticated: () => AbortSignal,
  matches: OwnerMatch,
) => Promise<unknown>;
const CLIENT_DEADLINE = 180_000;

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

// Raw-envelope compatibility for protocol fixtures, including standalone servers.
function exchange(path: string, request: unknown): Promise<JsonValue> {
  return exchangeWorkflowFrame(path, request, { timeoutMs: CLIENT_DEADLINE });
}
function exchangeDedicated(path: string, request: unknown): Promise<JsonValue> {
  return exchangeWorkflowFrame(path, request, { timeoutMs: CLIENT_DEADLINE }, "dedicated");
}

export type { Respond };
export { exchange, exchangeDedicated, handlers, serve };
