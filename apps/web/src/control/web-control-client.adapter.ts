import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { WebLink, WebLinkOptions, WebRevokeOptions } from "./web-access.types.ts";

const CONTROL_TIMEOUT_MS = 15_000;
const MAX_CONTROL_REPLY_BYTES = 4096;

function connectFailureError(error: unknown): Error {
  if (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ECONNREFUSED")
  ) {
    return new Error("seatd-web is not running for this root", { cause: error });
  }
  if (error instanceof Error && error.message.length > 0) {
    return new Error(`seatd-web is not running for this root: ${error.message}`, { cause: error });
  }
  return new Error("seatd-web is not running for this root", { cause: error });
}

class ManagementRequest {
  readonly #rootDir: string;
  #unsent: Uint8Array;
  readonly #decoder = new FrameDecoder({ maxFramesPerPush: 1 });
  #peer: Bun.Socket<undefined> | undefined;
  readonly #state: { isSettled: boolean } = { isSettled: false };
  #deadline: ReturnType<typeof setTimeout> | undefined;
  #resolve: ((result: JsonValue) => void) | undefined;
  #reject: ((failure: Error) => void) | undefined;

  constructor(rootDir: string, encoded: Uint8Array) {
    this.#rootDir = rootDir;
    this.#unsent = encoded;
  }

  run(): Promise<JsonValue> {
    return new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
      this.#deadline = setTimeout(
        () => this.#settle(new Error("Web management request timed out")),
        CONTROL_TIMEOUT_MS,
      );
      const connecting = Bun.connect<undefined>({
        unix: `${this.#rootDir}/web.sock`,
        socket: {
          open: (socket: Bun.Socket<undefined>): void => this.#flush(socket),
          data: (_socket: Bun.Socket<undefined>, chunk: Uint8Array): void => this.#receive(chunk),
          drain: (socket: Bun.Socket<undefined>): void => this.#flush(socket),
          close: (): void => this.#settle(new Error("Web management connection closed")),
          error: (): void => this.#settle(new Error("Web management connection failed")),
          connectError: (_socket: Bun.Socket<undefined>, error: Error): void =>
            this.#settle(connectFailureError(error)),
        },
      });
      void connecting.then(
        (connected: Bun.Socket<undefined>) => this.#flush(connected),
        (error: unknown) => this.#settle(connectFailureError(error)),
      );
    });
  }

  #settle(failure: Error | undefined, result?: JsonValue): void {
    if (this.#state.isSettled) {
      return;
    }
    this.#state.isSettled = true;
    clearTimeout(this.#deadline);
    this.#peer?.terminate();
    if (failure !== undefined) {
      this.#reject?.(failure);
    } else if (result !== undefined) {
      this.#resolve?.(result);
    }
  }

  #receive(chunk: Uint8Array): void {
    if (chunk.byteLength + this.#decoder.bufferedByteLength > MAX_CONTROL_REPLY_BYTES) {
      this.#settle(new Error("Invalid web management reply"));
      return;
    }
    const decoded = this.#decoder.push(chunk);
    const [frame] = decoded.frames;
    if (decoded.hasHitFrameCap || frame?.kind === "malformed") {
      this.#settle(new Error("Invalid web management reply"));
    } else if (frame?.kind === "payload") {
      this.#settle(undefined, frame.payload);
    }
  }

  #flush(connected: Bun.Socket<undefined>): void {
    this.#peer = connected;
    if (this.#state.isSettled) {
      connected.terminate();
      return;
    }
    if (this.#unsent.byteLength === 0) {
      return;
    }
    const written = connected.write(this.#unsent);
    if (written < 0) {
      this.#settle(new Error("Web management request could not be written"));
    } else if (written > 0) {
      this.#unsent = this.#unsent.subarray(written);
    }
  }
}

async function requestControl(rootDir: string, payload: JsonObject): Promise<JsonValue> {
  const encoded = encodeFrame(payload);
  if (!encoded.ok) {
    throw new Error("Web management request is too large");
  }
  return await new ManagementRequest(rootDir, encoded.value).run();
}
function readResult(reply: JsonValue): JsonObject {
  if (!isJsonObjectValue(reply)) {
    throw new Error("Invalid web management reply");
  }
  if (reply.ok !== true || !isJsonObjectValue(reply.result)) {
    let reason = "Web management request refused";
    if (typeof reply.reason === "string") {
      ({ reason } = reply);
    }
    throw new Error(reason);
  }
  return reply.result;
}

/** Only the private local management socket can mint a browser invitation. */
async function requestWebLink(options: WebLinkOptions): Promise<WebLink> {
  const result = readResult(
    await requestControl(options.rootDir, {
      action: "link",
      role: options.role ?? "host",
      isControl: options.isControl ?? false,
    }),
  );
  if (
    typeof result.url !== "string" ||
    typeof result.role !== "string" ||
    typeof result.expiresAt !== "number" ||
    (result.mode !== "watch" && result.mode !== "control")
  ) {
    throw new Error("Invalid web invitation reply");
  }
  return { url: result.url, role: result.role, expiresAt: result.expiresAt, mode: result.mode };
}

/** Revocation closes browser observers and leaves their seats alive. */
async function revokeWebAccess(options: WebRevokeOptions): Promise<number> {
  const result = readResult(await requestControl(options.rootDir, { action: "revoke" }));
  if (typeof result.revoked !== "number") {
    throw new Error("Invalid web revocation reply");
  }
  return result.revoked;
}

/** Read the active listener without issuing a credential or disturbing viewers. */
async function webStatus(rootDir: string): Promise<{ hostname: string; port: number; publicOrigin: string }> {
  const result = readResult(await requestControl(rootDir, { action: "status" }));
  const { hostname, port, publicOrigin } = result;
  if (typeof hostname !== "string" || typeof port !== "number" || typeof publicOrigin !== "string") {
    throw new Error("Invalid web listener reply");
  }
  return { hostname, port, publicOrigin };
}

export { requestWebLink, revokeWebAccess, webStatus };
