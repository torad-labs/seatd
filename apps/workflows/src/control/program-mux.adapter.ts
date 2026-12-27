import { capturePeer } from "@seatd/host/control-peer";
import { AUTH_DEADLINE_MS, MAX_UNAUTHENTICATED_CONNECTIONS, PROGRAM_PREFACE } from "@seatd/protocol/limits";
import { controlInspector } from "../composition/platform.ts";
import { handlers, type Respond } from "./socket.adapter.ts";

type Handler = Bun.SocketHandler<undefined>;
type Chunk = Parameters<NonNullable<Handler["data"]>>[1];
type SocketPeer = Bun.Socket<undefined>;
type Identity = ReturnType<typeof capturePeer>;

type Pending = Map<SocketPeer, { identity: Identity; deadline: ReturnType<typeof setTimeout> }>;

interface ProgramTransport {
  wrap(wire: Handler): Handler;
  bind(respond: Respond): Disposable;
}

interface Binding {
  readonly handler: Handler;
  readonly identities: WeakMap<SocketPeer, Identity>;
}

interface SelectionOptions {
  readonly wire: Handler;
  readonly selected: WeakMap<SocketPeer, Handler>;
  readonly identity: Identity;
  current(): Binding | undefined;
}

function select(socket: SocketPeer, bytes: Chunk, options: SelectionOptions): void {
  const { wire, selected, identity, current } = options;
  if (bytes[0] !== PROGRAM_PREFACE) {
    selected.set(socket, wire);
    wire.open?.(socket);
    wire.data?.(socket, bytes);
    return;
  }
  const binding = current();
  if (!binding) {
    socket.terminate();
    return;
  }
  const { handler, identities } = binding;
  identities.set(socket, identity);
  selected.set(socket, handler);
  handler.open?.(socket);
  identities.delete(socket);
  if (bytes.length > 1) {
    handler.data?.(socket, bytes.subarray(1));
  }
}

/** Only the selected protocol opens the socket. A split preface still selects exactly once. */
function multiplex(wire: Handler, pending: Pending, options: { current(): Binding | undefined }): Handler {
  const { current } = options;
  const inspect = controlInspector();
  const selected = new WeakMap<SocketPeer, Handler>();

  function release(socket: SocketPeer): Identity | undefined {
    const peer = pending.get(socket);
    pending.delete(socket);
    clearTimeout(peer?.deadline);
    return peer?.identity;
  }

  return {
    open(socket: SocketPeer): void {
      if (pending.size >= MAX_UNAUTHENTICATED_CONNECTIONS) {
        socket.terminate();
        return;
      }
      pending.set(socket, {
        identity: capturePeer(socket, inspect),
        deadline: setTimeout(() => socket.terminate(), AUTH_DEADLINE_MS),
      });
    },
    data(socket: SocketPeer, bytes: Chunk): void {
      if (bytes.length === 0) {
        return;
      }
      const identity = release(socket);
      if (identity === undefined) {
        selected.get(socket)?.data?.(socket, bytes);
      } else {
        select(socket, bytes, { identity, wire, selected, current });
      }
    },
    drain(socket: SocketPeer): void {
      selected.get(socket)?.drain?.(socket);
    },
    close(socket: SocketPeer, error?: Error): void {
      release(socket);
      const handler = selected.get(socket);
      selected.delete(socket);
      handler?.close?.(socket, error);
    },
    error(socket: SocketPeer, error: Error): void {
      const handler = selected.get(socket);
      if (handler?.error) {
        handler.error(socket, error);
      } else {
        socket.terminate();
      }
    },
  };
}

function programTransport(root: string): ProgramTransport {
  const pending: Pending = new Map();
  let active: Binding | undefined;
  return {
    bind(respond: Respond): Disposable {
      if (active) {
        throw new Error("Program control is already bound");
      }
      const identities = new WeakMap<SocketPeer, Identity>();
      const peers: Parameters<typeof handlers>[0] = new Map();
      const binding = { handler: handlers(peers, respond, root, identities), identities };
      active = binding;
      return {
        [Symbol.dispose](): void {
          if (active !== binding) {
            return;
          }
          active = undefined;
          for (const [socket, peer] of pending) {
            clearTimeout(peer.deadline);
            socket.terminate();
          }
          pending.clear();
          for (const [socket, peer] of peers) {
            peer.closed.abort();
            clearTimeout(peer.deadline);
            socket.terminate();
          }
          peers.clear();
        },
      };
    },
    wrap(wire: Handler): Handler {
      return multiplex(wire, pending, { current: (): Binding | undefined => active });
    },
  };
}

export { programTransport };
