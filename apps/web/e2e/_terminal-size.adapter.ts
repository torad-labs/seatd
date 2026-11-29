import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Page } from "playwright";

const WAIT_MS = 15_000;
const POLL_MS = 20;

// lib.dom omits Bun's documented options overload. No runtime binding is emitted.
declare const WebSocket: {
  new (url: string, options: Bun.WebSocketOptions): Bun.WebSocket;
};

interface ViewportSize {
  readonly cols: number;
  readonly rows: number;
}

interface ViewportResize extends ViewportSize {
  isAccepted: boolean;
}

function requestedViewport(request: JsonValue): ViewportResize | undefined {
  if (!isJsonObjectValue(request) || request.verb !== "watchResize" || !isJsonObjectValue(request.args)) {
    return undefined;
  }
  const { cols, rows } = request.args;
  if (typeof cols === "number" && typeof rows === "number") {
    return { cols, rows, isAccepted: false };
  }
  return undefined;
}

function acceptsViewport(reply: JsonValue, size: ViewportSize): boolean {
  if (!isJsonObjectValue(reply) || reply.ok !== true || !isJsonObjectValue(reply.result)) {
    return false;
  }
  return reply.result.viewport === true && reply.result.cols === size.cols && reply.result.rows === size.rows;
}

/** Observe the documented wire boundary without changing or delaying browser traffic. */
function observeTerminalSizes(page: Page): {
  requests: JsonValue[];
  responses: JsonValue[];
  viewportResizes: ViewportResize[];
} {
  const requests: JsonValue[] = [];
  const responses: JsonValue[] = [];
  const viewportResizes: ViewportResize[] = [];
  page.on("websocket", (socket) => {
    const sent = new FrameDecoder();
    const received = new FrameDecoder();
    const read = (payload: string | Uint8Array, decoder: FrameDecoder): JsonValue[] => {
      let bytes: Uint8Array;
      if (typeof payload === "string") {
        bytes = new TextEncoder().encode(payload);
      } else {
        bytes = payload;
      }
      return decoder.push(bytes).frames.flatMap((frame) => {
        if (frame.kind === "payload") {
          return [frame.payload];
        }
        return [];
      });
    };
    const pending: (ViewportResize | undefined)[] = [];
    socket.on("framesent", ({ payload }) => {
      for (const request of read(payload, sent)) {
        requests.push(request);
        const viewport = requestedViewport(request);
        pending.push(viewport);
        if (viewport !== undefined) {
          viewportResizes.push(viewport);
        }
      }
    });
    socket.on("framereceived", ({ payload }) => {
      for (const reply of read(payload, received)) {
        responses.push(reply);
        if (isJsonObjectValue(reply) && typeof reply.ok === "boolean") {
          const viewport = pending.shift();
          if (viewport !== undefined) {
            viewport.isAccepted = acceptsViewport(reply, viewport);
          }
        }
      }
    });
  });
  return { requests, responses, viewportResizes };
}

/** Local xterm fitting precedes the debounced request; wait for the actual accepted server grid. */
async function waitForViewportSize(
  receipts: { readonly responses: readonly JsonValue[] },
  size: { readonly cols: number; readonly rows: number },
  since = 0,
): Promise<void> {
  const isAccepted = (): boolean =>
    receipts.responses.slice(since).some((reply) => acceptsViewport(reply, size));
  const deadline = Date.now() + WAIT_MS;
  while (!isAccepted() && Date.now() < deadline) {
    await Bun.sleep(POLL_MS);
  }
  if (!isAccepted()) {
    throw new Error(`No accepted ${size.cols} by ${size.rows} viewport observed.`);
  }
}

/** A newer fit supersedes an acknowledged one, even while its application output is being drawn. */
async function waitForCurrentViewportSize(
  receipts: { readonly viewportResizes: readonly ViewportResize[] },
  since: number,
  isDrawn: (size: ViewportSize) => Promise<boolean>,
): Promise<ViewportSize> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const size = receipts.viewportResizes.at(-1);
    if (
      receipts.viewportResizes.length > since &&
      size?.isAccepted === true &&
      (await isDrawn(size)) &&
      size === receipts.viewportResizes.at(-1)
    ) {
      return size;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error("The current acknowledged viewport did not draw the PTY's size report.");
}

/** Set up a legal wide seat through the same HTTP pairing and WebSocket API as a remote controller. */
async function setCanonicalGrid(options: {
  readonly origin: string;
  readonly invitation: string;
  readonly seat: string;
  readonly cols: number;
  readonly rows: number;
}): Promise<void> {
  const credential = await exchangeInvitation(options.origin, options.invitation);
  const url = new URL("/api/terminal", options.origin);
  const isSecure = url.protocol === "https:";
  url.protocol = "ws:";
  if (isSecure) {
    url.protocol = "wss:";
  }
  const socket = new WebSocket(url.href, {
    protocols: ["seatd-v1", `seatd-session.${credential}`],
    headers: { origin: options.origin },
  });
  socket.binaryType = "arraybuffer";
  try {
    await resizeCanonicalSocket(socket, options);
  } finally {
    socket.close();
  }
}

async function exchangeInvitation(origin: string, invitation: string): Promise<string> {
  const code = new URLSearchParams(new URL(invitation).hash.slice(1)).get("code");
  const paired = await fetch(new URL("/api/pair", origin), {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  const session: unknown = await paired.json();
  if (
    !paired.ok ||
    typeof session !== "object" ||
    session === null ||
    !("credential" in session) ||
    typeof session.credential !== "string"
  ) {
    throw new Error("Canonical-grid setup invitation was refused.");
  }
  return session.credential;
}

function isSuccessfulReply(payload: JsonValue): boolean {
  return typeof payload === "object" && payload !== null && "ok" in payload && payload.ok === true;
}

async function resizeCanonicalSocket(
  socket: Bun.WebSocket,
  options: { readonly seat: string; readonly cols: number; readonly rows: number },
): Promise<void> {
  const decoder = new FrameDecoder();
  const request = encodeFrame({
    verb: "resize",
    args: { seat: options.seat, cols: options.cols, rows: options.rows },
  });
  if (!request.ok) {
    throw new Error("Canonical-grid setup request exceeds the frame limit.");
  }
  let isAuthenticated = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Canonical-grid setup timed out.")), WAIT_MS);
      socket.addEventListener("close", () => reject(new Error("Canonical-grid connection closed.")));
      socket.addEventListener("error", () => reject(new Error("Canonical-grid connection failed.")));
      const reply = (payload: JsonValue): void => {
        if (!isSuccessfulReply(payload)) {
          reject(new Error("Canonical-grid setup was refused."));
          return;
        }
        if (isAuthenticated) {
          resolve();
          return;
        }
        isAuthenticated = true;
        socket.send(request.value);
      };
      socket.addEventListener("message", (event: Event) => {
        try {
          readSocketFrames(event, decoder).forEach(reply);
        } catch (error) {
          reject(error);
        }
      });
    });
  } finally {
    clearTimeout(timer);
  }
}

function readSocketFrames(event: Event, decoder: FrameDecoder): JsonValue[] {
  if (!("data" in event && event.data instanceof ArrayBuffer)) {
    throw new Error("Canonical-grid setup received a non-binary frame.");
  }
  return decoder.push(new Uint8Array(event.data)).frames.map((frame) => {
    if (frame.kind !== "payload") {
      throw new Error("Canonical-grid setup received a malformed frame.");
    }
    return frame.payload;
  });
}

/**
 * xterm's public rendered cell and screen boxes reveal the actual allocated column count. The first
 * char-measure element always holds one character repeated: it is the last character xterm measured for its
 * width cache, which after a cache-clearing repaint of space-free output is the cursor row's space. Its box
 * gives the monospace character width whatever that character is; requiring a non-space character made this
 * read wait for output that an idle application may never send.
 */
async function readRenderedGrid(page: Page): Promise<{ cols: number; rows: number }> {
  const screen = await page.locator("#terminal .xterm-screen").boundingBox();
  const measurement = page.locator("#terminal .xterm-char-measure-element").first();
  const cell = await measurement.boundingBox();
  const characters = Array.from((await measurement.textContent()) ?? "").length;
  if (screen === null || cell === null || cell.width === 0 || characters === 0) {
    throw new Error("The rendered terminal has no measurable grid.");
  }
  return {
    cols: Math.round((screen.width * characters) / cell.width),
    rows: await page.locator("#terminal .xterm-rows > div").count(),
  };
}

export {
  observeTerminalSizes,
  readRenderedGrid,
  setCanonicalGrid,
  waitForCurrentViewportSize,
  waitForViewportSize,
};
