import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";

/**
 * What the stand-in daemon does on the wire, apart from deciding what to answer: the outbound queue the
 * socket drains, replies in request order, and reading the fields of a request a client may have got wrong.
 */

/** `toString(36)` writes a number with the digits and the letters: the shortest random name. */
const RANDOM_NAME_RADIX = 36;

/** What the daemon's outbound queue sends through: the connected peer's socket. */
export interface Peer {
  write(bytes: Uint8Array): number;
  end(): void;
}

/** What the socket did not take yet, sent on its drain, in order, as the daemon's outbound queue does. */
export interface Outbound {
  /** Sends to this peer from now on. */
  adopt(peer: Peer): void;
  sendBytes(bytes: Uint8Array): void;
  /** Encodes one payload as a frame and sends it. */
  sendPayload(payload: JsonValue): void;
  /** Sends what is queued, as far as the socket takes it. */
  flush(): void;
  /** Ends the connection from the daemon's side. */
  end(): void;
  unsentBytes(): number;
}

export function createOutbound(): Outbound {
  const queue: Uint8Array[] = [];
  let peer: Peer | undefined;
  const flush = (): void => {
    const target = peer;
    if (target === undefined) {
      return;
    }
    while (queue.length > 0) {
      const [head] = queue;
      if (head === undefined) {
        return;
      }
      const written = target.write(head);
      if (written < head.byteLength) {
        queue[0] = head.subarray(Math.max(written, 0));
        return;
      }
      queue.shift();
    }
  };
  const sendBytes = (bytes: Uint8Array): void => {
    queue.push(bytes);
    flush();
  };
  return {
    adopt(socket: Peer): void {
      peer = socket;
    },
    sendBytes,
    sendPayload(payload: JsonValue): void {
      const encoded = encodeFrame(payload);
      if (encoded.ok) {
        sendBytes(encoded.value);
      }
    },
    flush,
    end(): void {
      peer?.end();
    },
    unsentBytes(): number {
      return queue.reduce((total, bytes) => total + bytes.byteLength, 0);
    },
  };
}

/** Replies leave in request order, even when one of them is late. */
export function createReplier(outbound: Outbound): (outcome: JsonValue | Promise<JsonValue>) => void {
  let replyChain: Promise<void> = Promise.resolve();
  return (outcome: JsonValue | Promise<JsonValue>): void => {
    replyChain = replyChain.then(async (): Promise<void> => {
      outbound.sendPayload(await outcome);
    });
  };
}

/** A frame's payload as a request. Anything that is not an object has none of a request's fields. */
export function requestOf(payload: JsonValue): JsonObject {
  if (isJsonObjectValue(payload)) {
    return payload;
  }
  return {};
}

/** The fields of a request's `args`, or none when the client sent something else. */
export function fieldsOf(value: JsonValue | undefined): JsonObject {
  if (isJsonObjectValue(value)) {
    return value;
  }
  return {};
}

/** A field of a request as text. Only a string is what a client is meant to send, and any other value is named. */
export function textOf(value: JsonValue | undefined): string {
  if (value === undefined) {
    return "undefined";
  }
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value);
}

/** The `enc` a write frame names, or undefined when it names none and the bytes are UTF-8 text. */
export function encodingOf(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

/** The grid an attach asked for, or undefined for the seat's own byte stream. */
export function gridOf(
  viewport: JsonValue | undefined,
): { readonly cols: number; readonly rows: number } | undefined {
  if (viewport === undefined) {
    return undefined;
  }
  const fields = fieldsOf(viewport);
  return { cols: Number(fields.cols), rows: Number(fields.rows) };
}

/** A fresh socket path under the temporary folder, or `<folder>/seatd.sock` when a folder is given. */
export function standInSocketPath(folder?: string): string {
  if (folder !== undefined) {
    return `${folder}/seatd.sock`;
  }
  return `${Bun.env.TMPDIR ?? "/tmp"}/seatd-attach-${Math.random().toString(RANDOM_NAME_RADIX).slice(2)}.sock`;
}
