import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";

const RESPONSE_TIMEOUT_MS = 15_000;

// lib.dom omits Bun's documented options overload. This declaration emits no runtime binding.
declare const WebSocket: {
  new (url: string, options: Bun.WebSocketOptions): Bun.WebSocket;
};

async function withinDeadline<Value>(promise: Promise<Value>): Promise<Value> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<Value>((_resolve, reject) => {
        deadline = setTimeout(() => reject(new Error("Browser response timed out")), RESPONSE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

class GatewayBrowser {
  readonly socket: Bun.WebSocket;
  readonly #decoder = new FrameDecoder();
  readonly #queued: JsonValue[] = [];
  readonly #waiting: ((payload: JsonValue) => void)[] = [];
  readonly #closed: Promise<CloseEvent>;

  constructor(options: { readonly port: number; readonly credential: string; readonly origin: string }) {
    this.socket = new WebSocket(`ws://127.0.0.1:${options.port}/api/terminal`, {
      protocols: ["seatd-v1", `seatd-session.${options.credential}`],
      headers: { origin: options.origin },
    });
    this.socket.binaryType = "arraybuffer";
    this.socket.addEventListener("message", (event: Event) => this.#receive(event));
    this.#closed = new Promise((resolve) => this.socket.addEventListener("close", resolve, { once: true }));
  }

  #receive(event: Event): void {
    if (!("data" in event)) {
      return;
    }
    const chunk: unknown = event.data;
    if (!(chunk instanceof ArrayBuffer)) {
      return;
    }
    for (const frame of this.#decoder.push(new Uint8Array(chunk)).frames) {
      if (frame.kind === "payload") {
        const resolve = this.#waiting.shift();
        if (resolve === undefined) {
          this.#queued.push(frame.payload);
        } else {
          resolve(frame.payload);
        }
      }
    }
  }

  next(): Promise<JsonValue> {
    const frame = this.#queued.shift();
    let arriving: Promise<JsonValue>;
    if (frame === undefined) {
      arriving = new Promise((resolve) => this.#waiting.push(resolve));
    } else {
      arriving = Promise.resolve(frame);
    }
    return withinDeadline(
      Promise.race([
        arriving,
        this.#closed.then((event: CloseEvent): never => {
          throw new Error(`Browser closed ${event.code}: ${event.reason}`);
        }),
      ]),
    );
  }

  send(payload: JsonValue): void {
    const encoded = encodeFrame(payload);
    if (!encoded.ok) {
      throw new Error("Test frame is too large");
    }
    this.socket.send(encoded.value);
  }

  closed(): Promise<CloseEvent> {
    return withinDeadline(this.#closed);
  }
}

export { GatewayBrowser };
