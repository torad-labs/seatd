import type { BrowserWire } from "./browser-wire.adapter.ts";

const MAX_PENDING_BYTES = 1_048_576;
const WRITE_BYTES = 16_384;

function utf8Binary(text: string): string {
  let bytes = "";
  for (const byte of new TextEncoder().encode(text)) {
    bytes += String.fromCharCode(byte);
  }
  return bytes;
}

interface BrowserInputOptions {
  send(bytes: string): Promise<unknown>;
  onError(error: unknown): void;
}

/** A bounded FIFO; keys arriving during one acknowledged write share the next write. */
export class BrowserInput {
  readonly #options: BrowserInputOptions;
  #pending = "";
  readonly #state: { isSending: boolean; isClosed: boolean } = { isSending: false, isClosed: false };
  #drained = Promise.resolve();

  constructor(options: BrowserInputOptions) {
    this.#options = options;
  }

  write(text: string, options?: { readonly isBinary: boolean }): Promise<void> {
    if (this.#state.isClosed || text.length === 0) {
      return this.#drained;
    }
    if (text.length > MAX_PENDING_BYTES) {
      this.#fail(new Error("Terminal input is backed up. Reconnect to continue."));
      return this.#drained;
    }
    let bytes = text;
    if (options?.isBinary !== true) {
      bytes = utf8Binary(text);
    }
    if (this.#pending.length + bytes.length > MAX_PENDING_BYTES) {
      this.#fail(new Error("Terminal input is backed up. Reconnect to continue."));
      return this.#drained;
    }
    this.#pending += bytes;
    if (!this.#state.isSending) {
      this.#state.isSending = true;
      this.#drained = this.#send();
    }
    return this.#drained;
  }

  async #send(): Promise<void> {
    try {
      while (!this.#state.isClosed && this.#pending.length > 0) {
        const end = Math.min(this.#pending.length, WRITE_BYTES);
        const bytes = this.#pending.slice(0, end);
        this.#pending = this.#pending.slice(end);
        await this.#options.send(bytes);
      }
    } catch (error) {
      this.#fail(error);
    } finally {
      this.#state.isSending = false;
    }
  }

  #fail(error: unknown): void {
    if (!this.#state.isClosed) {
      this.#state.isClosed = true;
      this.#pending = "";
      this.#options.onError(error);
    }
  }
}

export function createBrowserInput(
  stream: BrowserWire,
  options: {
    readonly seat: string;
    isCurrent(): boolean;
    onError(error: unknown): void;
  },
): BrowserInput {
  return new BrowserInput({
    send: async (bytes: string): Promise<void> => {
      if (options.isCurrent()) {
        await stream.call("write", { seat: options.seat, bytes: btoa(bytes), enc: "base64" });
      }
    },
    onError: (error: unknown): void => {
      if (options.isCurrent()) {
        stream.close();
        options.onError(error);
      }
    },
  });
}
