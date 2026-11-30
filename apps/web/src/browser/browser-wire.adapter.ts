import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import { readInboundFrame } from "@seatd/protocol/inbound-frame";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { ResponseFrame, SeatEventMessage } from "@seatd/protocol/messages.types";
import { BrowserReplyError } from "./browser-reply-error.adapter.ts";

const MAX_PENDING_REPLIES = 64;
const MAX_BUFFER_BYTES = 1_048_576;
const REPLY_TIMEOUT_MS = 15_000;

function describeReplyError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.length > 0) {
    return error;
  }
  return "unexpected error";
}

interface PendingReply {
  resolve(value: JsonValue): void;
  reject(reason: Error): void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly onReply: (() => void) | undefined;
}

export interface BrowserWireOptions {
  readonly credential: string;
  onEvent(event: SeatEventMessage): void;
  onClose(reason: string): void;
}

/** One FIFO protocol connection; a timed-out reply closes it to preserve reply ordering. */
export class BrowserWire {
  readonly ready: Promise<JsonValue>;
  readonly #socket: WebSocket;
  readonly #decoder = new FrameDecoder();
  readonly #pending: PendingReply[] = [];
  readonly #options: BrowserWireOptions;
  #isClosed = false;

  constructor(options: BrowserWireOptions) {
    this.#options = options;
    const url = new URL("/api/terminal", location.href);
    url.protocol = "ws:";
    if (location.protocol === "https:") {
      url.protocol = "wss:";
    }
    this.#socket = new WebSocket(url, ["seatd-v1", `seatd-session.${options.credential}`]);
    this.#socket.binaryType = "arraybuffer";
    this.ready = this.#expectReply();
    this.#socket.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (!(event.data instanceof ArrayBuffer)) {
        this.#fail("The server sent an invalid terminal frame.");
        return;
      }
      this.#receive(new Uint8Array(event.data));
    });
    this.#socket.addEventListener("close", (event) =>
      this.#fail(event.reason || "Connection interrupted. Reconnect to continue."),
    );
    this.#socket.addEventListener("error", () => this.#fail("Cannot connect. Check access and reconnect."));
  }

  call(verb: string, args?: JsonObject): Promise<JsonValue> {
    return this.callWithReply({ verb, args });
  }

  /** Observe an accepted reply before any following paint in the same WebSocket message. */
  callWithReply(request: {
    readonly verb: string;
    readonly args: JsonObject | undefined;
    onReply?(): void;
  }): Promise<JsonValue> {
    if (this.#isClosed || this.#socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("The terminal is disconnected."));
    }
    if (this.#pending.length >= MAX_PENDING_REPLIES || this.#socket.bufferedAmount > MAX_BUFFER_BYTES) {
      this.#fail("This connection cannot keep up. Reconnect to continue.");
      return Promise.reject(new Error("The terminal connection is full."));
    }
    const { verb, args, onReply } = request;
    let payload: JsonObject = { verb };
    if (args !== undefined) {
      payload = { verb, args };
    }
    const frame = encodeFrame(payload);
    if (!frame.ok) {
      return Promise.reject(new Error("That input exceeds the terminal frame limit."));
    }
    const reply = this.#expectReply(onReply);
    this.#socket.send(new Uint8Array(frame.value));
    return reply;
  }

  close(): void {
    this.#fail("Disconnected.");
  }

  #expectReply(onReply?: () => void): Promise<JsonValue> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.#fail("The server did not answer. Reconnect to continue."),
        REPLY_TIMEOUT_MS,
      );
      this.#pending.push({ resolve, reject, timer, onReply });
    });
  }

  #receive(chunk: Uint8Array): void {
    const decoded = this.#decoder.push(chunk);
    if (decoded.hasHitFrameCap) {
      this.#fail("The server exceeded the terminal frame limit.");
      return;
    }
    for (const frame of decoded.frames) {
      if (frame.kind === "malformed") {
        this.#fail("The server sent an unreadable frame.");
        return;
      }
      const message = readInboundFrame(frame.payload);
      if (!message.ok) {
        this.#fail("The server sent an unreadable terminal message.");
        return;
      }
      if (message.value.kind === "event") {
        this.#options.onEvent(message.value.event);
      } else {
        this.#reply(message.value.response);
      }
    }
  }

  #reply(response: ResponseFrame): void {
    const pending = this.#pending.shift();
    if (pending === undefined) {
      this.#fail("The server sent an unexpected reply.");
      return;
    }
    clearTimeout(pending.timer);
    if (response.ok) {
      try {
        pending.onReply?.();
      } catch (error: unknown) {
        const reason = `Cannot apply the terminal reply: ${describeReplyError(error)}`;
        pending.reject(new Error(reason, { cause: error }));
        this.#fail(reason);
        return;
      }
      pending.resolve(response.result);
    } else {
      pending.reject(new BrowserReplyError(response));
    }
  }

  #fail(reason: string): void {
    if (this.#isClosed) {
      return;
    }
    this.#isClosed = true;
    this.#socket.close();
    for (const pending of this.#pending.splice(0)) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.#options.onClose(reason);
  }
}
