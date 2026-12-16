import { type DecodedFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { type ClientFailure, transportFailure } from "./client-failure.ts";

function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** What the socket's handlers and the transport's own methods share. */
interface TransportState {
  readonly decoder: FrameDecoder;
  readonly outbound: Uint8Array[];
  isOpen: boolean;
}

/** The socket the transport is over, with no data of its own attached. */
type ConnectedSocket = Bun.Socket<undefined>;

/**
 * Writes the queue's head. Returns whether the socket took all of it, so the next one may follow. A
 * partial write keeps its unwritten tail at the head of the queue.
 */
function writeHead(
  outbound: Uint8Array[],
  head: Uint8Array,
  writeBytes: (bytes: Uint8Array) => number,
): boolean {
  const written = writeBytes(head);
  if (written < 0) {
    return false;
  }
  if (written < head.byteLength) {
    outbound[0] = head.subarray(written);
    return false;
  }
  outbound.shift();
  return true;
}

/**
 * Writes until the socket stops accepting, keeping the unwritten tail of a partial write. Takes
 * the socket's write as a function, so the queue needs to know nothing about the socket.
 */
function drainOutbound(outbound: Uint8Array[], writeBytes: (bytes: Uint8Array) => number): void {
  while (outbound.length > 0) {
    const [head] = outbound;
    if (head === undefined) {
      outbound.shift();
    } else if (!writeHead(outbound, head, writeBytes)) {
      return;
    }
  }
}

function noteClosed(state: TransportState, options: SocketTransportOptions, reason: string): void {
  if (!state.isOpen) {
    return;
  }
  state.isOpen = false;
  options.onClose(reason);
}

/** The transport over a connected socket: its writes queue in the state, its reads pause and resume. */
function transportOver(socket: ConnectedSocket, state: TransportState): SocketTransport {
  return {
    get isOpen(): boolean {
      return state.isOpen;
    },
    write(bytes: Uint8Array): boolean {
      if (!state.isOpen) {
        return false;
      }
      state.outbound.push(bytes);
      drainOutbound(state.outbound, (queued) => socket.write(queued));
      return true;
    },
    pauseReads(): void {
      if (state.isOpen) {
        socket.pause();
      }
    },
    resumeReads(): void {
      if (state.isOpen) {
        socket.resume();
      }
    },
    close(): void {
      if (!state.isOpen) {
        return;
      }
      socket.end();
    },
  };
}

export interface SocketTransportOptions {
  readonly socketPath: string;
  /** Called once per decoded frame, in arrival order. */
  onFrame(frame: DecodedFrame): void;
  /** Called once, when the socket goes away for any reason. */
  onClose(reason: string): void;
}

export interface SocketTransport {
  readonly isOpen: boolean;
  /** Queues bytes and writes what the socket accepts now. False once the socket is gone. */
  write(bytes: Uint8Array): boolean;
  /**
   * Stops reading the socket. What the daemon sends then waits in the kernel, and once that fills, in the
   * daemon's own queue for this connection, which is where its limits apply. A consumer that cannot keep
   * up holds the daemon back this way instead of holding everything in memory.
   */
  pauseReads(): void;
  /** Reads the socket again after `pauseReads`. */
  resumeReads(): void;
  close(): void;
}

/**
 * The connection to the daemon: a unix socket, frames in, bytes out. It understands backpressure in
 * both directions and nothing else: bytes the socket cannot take yet wait for its drain, and reads
 * stop while the consumer asks them to. Correlating replies with requests belongs a layer up.
 */
export async function openSocketTransport(
  options: SocketTransportOptions,
): Promise<Result<SocketTransport, ClientFailure>> {
  const state: TransportState = { decoder: new FrameDecoder(), outbound: [], isOpen: true };

  try {
    const socket = await Bun.connect({
      unix: options.socketPath,
      socket: {
        binaryType: "uint8array",
        data(_connection: ConnectedSocket, chunk: Uint8Array): void {
          for (const frame of state.decoder.push(chunk).frames) {
            options.onFrame(frame);
          }
        },
        drain(connection: ConnectedSocket): void {
          drainOutbound(state.outbound, (bytes) => connection.write(bytes));
        },
        close(): void {
          noteClosed(state, options, "the daemon closed the connection");
        },
        error(_connection: ConnectedSocket, error: Error): void {
          noteClosed(state, options, reasonOf(error));
        },
        connectError(_connection: ConnectedSocket, error: Error): void {
          noteClosed(state, options, reasonOf(error));
        },
      },
    });
    return ok(transportOver(socket, state));
  } catch (error) {
    return err(transportFailure(reasonOf(error)));
  }
}

export { drainOutbound };
