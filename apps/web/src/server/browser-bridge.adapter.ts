import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { readRoleToken } from "../control/web-control-server.adapter.ts";
import type { BrowserBridge, BrowserPeer } from "./gateway.types.ts";
import { canForwardWebFrame } from "./watch-access.policy.ts";
import { MAX_BROWSER_MESSAGE_BYTES, MAX_BROWSER_OUTBOUND_BYTES } from "./web-limits.policy.ts";

/** What may wait to be written to the daemon for this browser, a queue of its own beside the browser socket's. */
const MAX_DAEMON_INPUT_QUEUE_BYTES = 524_288;
const MAX_CONNECTION_BYTES_PER_SECOND = 4_194_304;
const BYTE_WINDOW_MS = 1000;
const DAEMON_CONNECT_DEADLINE_MS = 15_000;
const FRAME_DEADLINE_MS = 5000;
const CLOSE_NORMAL = 1000;
const CLOSE_POLICY = 1008;
const CLOSE_TOO_LARGE = 1009;
const CLOSE_FAILURE = 1011;
const CLOSE_BACKPRESSURE = 1013;

function describeConnectFailure(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

class BrowserBridgeAdapter implements BrowserBridge {
  readonly #browser: Bun.ServerWebSocket<BrowserPeer>;
  readonly #context: BrowserPeer;
  readonly #decoder = new FrameDecoder({ maxFramesPerPush: 32 });
  readonly #pending: Uint8Array[] = [];
  #peer: Bun.Socket<undefined> | undefined;
  #queuedBytes = 0;
  readonly #state: { isClosed: boolean } = { isClosed: false };
  #incompleteDeadline: ReturnType<typeof setTimeout> | undefined;
  #authenticationDeadline: ReturnType<typeof setTimeout> | undefined;
  #expiryDeadline: ReturnType<typeof setTimeout> | undefined;
  #unobserve: (() => void) | undefined;
  #windowStarted = performance.now();
  #inboundBytes = 0;

  constructor(browser: Bun.ServerWebSocket<BrowserPeer>) {
    this.#browser = browser;
    this.#context = browser.data;
  }

  start(): BrowserBridge {
    this.#authenticationDeadline = setTimeout(
      () => this.#disconnect(CLOSE_FAILURE, "Daemon connection timed out"),
      DAEMON_CONNECT_DEADLINE_MS,
    );
    this.#expiryDeadline = setTimeout(
      () => this.#disconnect(CLOSE_POLICY, "Browser session expired; request a new link"),
      Math.max(0, this.#context.grant.expiresAt - Date.now()),
    );
    this.#unobserve = this.#context.access.observe(this.#context.credential, () =>
      this.#disconnect(CLOSE_POLICY, "Browser access revoked"),
    );
    if (this.#unobserve === undefined) {
      queueMicrotask(() => this.#disconnect(CLOSE_POLICY, "Browser session is no longer valid"));
    } else {
      void this.#connect().catch((error: unknown) => {
        process.stderr.write(
          `seatd-web: daemon bridge connection failed: ${describeConnectFailure(error)}\n`,
        );
        this.#disconnect(CLOSE_FAILURE, "Cannot connect to the daemon for this role");
      });
    }
    return this;
  }

  #disconnect(code: number, reason: string): void {
    if (this.#state.isClosed) {
      return;
    }
    this.#state.isClosed = true;
    clearTimeout(this.#incompleteDeadline);
    clearTimeout(this.#authenticationDeadline);
    clearTimeout(this.#expiryDeadline);
    this.#unobserve?.();
    this.#peer?.terminate();
    this.#pending.length = 0;
    this.#queuedBytes = 0;
    this.#browser.close(code, reason);
  }

  #drain(): void {
    const peer = this.#peer;
    if (peer === undefined || this.#state.isClosed) {
      return;
    }
    while (this.#pending.length > 0) {
      const [head] = this.#pending;
      if (head === undefined) {
        return;
      }
      const written = peer.write(head);
      if (written < 0) {
        this.#disconnect(CLOSE_FAILURE, "Daemon connection failed");
        return;
      }
      this.#queuedBytes -= written;
      if (written < head.byteLength) {
        this.#pending[0] = head.subarray(written);
        return;
      }
      this.#pending.shift();
    }
  }

  #enqueue(chunk: Uint8Array): void {
    if (this.#queuedBytes + chunk.byteLength > MAX_DAEMON_INPUT_QUEUE_BYTES) {
      this.#disconnect(CLOSE_BACKPRESSURE, "Terminal input is backed up; reconnect");
      return;
    }
    this.#pending.push(chunk);
    this.#queuedBytes += chunk.byteLength;
    this.#drain();
  }

  #sendOutput(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
    if (this.#state.isClosed) {
      return;
    }
    if (this.#authenticationDeadline !== undefined) {
      clearTimeout(this.#authenticationDeadline);
      this.#authenticationDeadline = undefined;
    }
    if (this.#browser.getBufferedAmount() + chunk.byteLength > MAX_BROWSER_OUTBOUND_BYTES) {
      this.#disconnect(CLOSE_BACKPRESSURE, "Terminal output is backed up; reconnect");
      return;
    }
    const sent = this.#browser.sendBinary(chunk);
    if (sent === -1) {
      socket.pause();
    } else if (sent === 0) {
      this.#disconnect(CLOSE_FAILURE, "Browser connection closed");
    }
  }

  #attachPeer(connected: Bun.Socket<undefined>): void {
    if (this.#state.isClosed) {
      connected.terminate();
      return;
    }
    if (this.#peer === undefined) {
      this.#peer = connected;
    }
    this.#drain();
  }

  async #connect(): Promise<void> {
    const token = await readRoleToken(this.#context.rootDir, this.#context.grant.role);
    if (this.#state.isClosed) {
      return;
    }
    const authentication = encodeFrame({ token });
    if (authentication.ok) {
      // Authentication precedes every browser request, including ones queued during connect.
      this.#pending.unshift(authentication.value);
      this.#queuedBytes += authentication.value.byteLength;
    }
    const connected = await Bun.connect<undefined>({
      unix: pathInRoot(this.#context.rootDir, ROOT_FILE.socket),
      socket: {
        open: (socket: Bun.Socket<undefined>): void => this.#attachPeer(socket),
        data: (socket: Bun.Socket<undefined>, chunk: Uint8Array): void => this.#sendOutput(socket, chunk),
        drain: (): void => this.#drain(),
        close: (): void => this.#disconnect(CLOSE_FAILURE, "Daemon connection closed; reconnect"),
        error: (): void => this.#disconnect(CLOSE_FAILURE, "Daemon connection failed"),
        connectError: (): void =>
          this.#disconnect(CLOSE_FAILURE, "Cannot connect to the daemon for this role"),
      },
    });
    this.#attachPeer(connected);
  }

  #canRead(chunk: Uint8Array): boolean {
    if (this.#state.isClosed || this.#context.access.authenticate(this.#context.credential) === undefined) {
      this.#disconnect(CLOSE_POLICY, "Browser session expired or revoked");
      return false;
    }
    const now = performance.now();
    if (now - this.#windowStarted >= BYTE_WINDOW_MS) {
      this.#windowStarted = now;
      this.#inboundBytes = 0;
    }
    this.#inboundBytes += chunk.byteLength;
    if (
      chunk.byteLength > MAX_BROWSER_MESSAGE_BYTES ||
      this.#inboundBytes > MAX_CONNECTION_BYTES_PER_SECOND
    ) {
      this.#disconnect(CLOSE_TOO_LARGE, "Terminal input exceeds the connection limit");
      return false;
    }
    return true;
  }

  receive(chunk: Uint8Array): void {
    if (!this.#canRead(chunk)) {
      return;
    }
    const decoded = this.#decoder.push(chunk);
    if (decoded.hasHitFrameCap) {
      this.#disconnect(CLOSE_TOO_LARGE, "Too many frames in one message");
      return;
    }
    for (const frame of decoded.frames) {
      if (frame.kind !== "payload" || !canForwardWebFrame(frame.payload, this.#context.grant.mode)) {
        this.#disconnect(CLOSE_POLICY, "Request refused by browser access mode");
        return;
      }
      const encoded = encodeFrame(frame.payload);
      if (encoded.ok) {
        this.#enqueue(encoded.value);
      }
    }
    if (this.#decoder.bufferedByteLength === 0) {
      clearTimeout(this.#incompleteDeadline);
      this.#incompleteDeadline = undefined;
    } else if (this.#incompleteDeadline === undefined) {
      this.#incompleteDeadline = setTimeout(
        () => this.#disconnect(CLOSE_POLICY, "Incomplete terminal frame timed out"),
        FRAME_DEADLINE_MS,
      );
    }
  }

  resume(): void {
    if (!this.#state.isClosed) {
      this.#peer?.resume();
    }
  }

  close(): void {
    this.#disconnect(CLOSE_NORMAL, "Browser disconnected");
  }
}

/** A browser owns one observer socket. Destroying it never signals the terminal process. */
export function openBrowserBridge(browser: Bun.ServerWebSocket<BrowserPeer>): BrowserBridge {
  return new BrowserBridgeAdapter(browser).start();
}
