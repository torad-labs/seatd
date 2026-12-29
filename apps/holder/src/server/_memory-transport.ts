import type { EncodedFrame } from "@seatd/holder-protocol/holder-encoders";
import { createHolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import type { HolderMessage } from "@seatd/holder-protocol/holder-messages.types";
import { readHolderFrame } from "@seatd/holder-protocol/holder-readers";
import type { ServerConnectionHandler, Transport } from "./socket-listener.port.ts";

/*
 * A socket in memory, for the server's tests: it takes bytes up to the room the test gives it, records them, and
 * reads them back as the holder's messages. Its peer side says frames to the server as a controller would.
 */

interface PeerState {
  room: number;
  written: Uint8Array[];
  isEnded: boolean;
  isDestroyed: boolean;
}

/** The messages of what the holder wrote, in the pieces the socket took. */
function _messagesOf(chunks: readonly Uint8Array[]): HolderMessage[] {
  const decoder = createHolderFrameDecoder();
  const frames = chunks.flatMap((chunk: Uint8Array) => {
    const pushed = decoder.push(chunk);
    if (pushed.failure !== undefined) {
      throw new Error(`the holder wrote frames that do not read: ${pushed.failure.kind}`);
    }
    return pushed.frames;
  });
  return frames.map((frame): HolderMessage => {
    const read = readHolderFrame(frame);
    if (!read.ok || read.value === undefined) {
      throw new Error(`the holder wrote a frame that does not read as its own: kind ${frame.kind}`);
    }
    return read.value;
  });
}

function _transportOf(state: PeerState): Transport {
  return {
    write: (bytes: Uint8Array): number => {
      const taken = Math.min(state.room, bytes.byteLength);
      state.room -= taken;
      if (taken > 0) {
        state.written.push(bytes.slice(0, taken));
      }
      return taken;
    },
    end: (): void => {
      state.isEnded = true;
    },
    destroy: (): void => {
      state.isDestroyed = true;
    },
  };
}

/** A controller's end of one memory socket. */
export interface MemoryPeer {
  readonly isEnded: boolean;
  readonly isDestroyed: boolean;
  /** Sends one frame to the server. */
  say(frame: EncodedFrame): void;
  /** Sends raw bytes to the server. */
  sayBytes(bytes: Uint8Array): void;
  /** Every message the server wrote, read as the holder's frames. */
  messages(): HolderMessage[];
  /** Every byte the server wrote. */
  writtenBytes(): number;
  /** The socket takes this many more bytes, then reports that it drained. */
  makeRoom(bytes: number): void;
  /** The peer closed its end. */
  close(): void;
}

/** Bytes the socket takes with nothing said: more than any test writes. */
export const UNLIMITED_ROOM: number = Number.MAX_SAFE_INTEGER;

/** Opens a connection to the server, whose socket takes `room` bytes before it is full. */
export function connectPeer(handler: ServerConnectionHandler, room: number = UNLIMITED_ROOM): MemoryPeer {
  const state: PeerState = { room, written: [], isEnded: false, isDestroyed: false };
  const hooks = handler.opened(_transportOf(state));
  return {
    get isEnded(): boolean {
      return state.isEnded;
    },
    get isDestroyed(): boolean {
      return state.isDestroyed;
    },
    say: (frame: EncodedFrame): void => {
      if (!frame.ok) {
        throw new Error("a test frame was too large to encode");
      }
      hooks.received(frame.value);
    },
    sayBytes: (bytes: Uint8Array): void => hooks.received(bytes),
    messages: (): HolderMessage[] => _messagesOf(state.written),
    writtenBytes: (): number =>
      state.written.reduce((total: number, chunk: Uint8Array): number => total + chunk.byteLength, 0),
    makeRoom: (bytes: number): void => {
      state.room += bytes;
      hooks.drained();
    },
    close: (): void => hooks.closed(),
  };
}
