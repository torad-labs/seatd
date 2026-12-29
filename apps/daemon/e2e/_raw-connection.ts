import { buildTokenFrame } from "@seatd/protocol/frame-builders";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { objectOf } from "./_json-reading.ts";
import { createRawPayloads, frameObject, framePayload } from "./_raw-frames.ts";

/**
 * A connection that speaks raw frames, for the wire shapes the client library will not produce:
 * malformed payloads and unregistered verbs. Replies and events arrive in wire order; `next` reads
 * them one at a time, and `nextPayload` reads the next one as the text the daemon framed, for a test
 * that pins its bytes.
 */
export interface RawConnection {
  /** The hello's payload, as the daemon framed it. */
  readonly helloPayload: string;
  sendPayload(payload: string): void;
  send(object: JsonObject): void;
  next(): Promise<JsonObject>;
  nextPayload(): Promise<string>;
  close(): void;
}

export async function connectRaw(socketPath: string, token: string): Promise<RawConnection> {
  const payloads = createRawPayloads();
  const socket = await Bun.connect({
    unix: socketPath,
    socket: {
      data(_peer: Bun.Socket<undefined>, chunk: Uint8Array): void {
        payloads.accept(chunk);
      },
    },
  });
  const send = (object: JsonObject): void => {
    socket.write(frameObject(object));
  };
  send(buildTokenFrame(token));
  const helloPayload = await payloads.next();
  if (objectOf(helloPayload).ok !== true) {
    socket.terminate();
    throw new Error(`the raw handshake was refused: ${helloPayload}`);
  }
  return {
    helloPayload,
    sendPayload: (payload: string): void => {
      socket.write(framePayload(payload));
    },
    send,
    next: async (): Promise<JsonObject> => objectOf(await payloads.next()),
    nextPayload: (): Promise<string> => payloads.next(),
    close: (): void => {
      socket.terminate();
    },
  };
}
