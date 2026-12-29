import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Page } from "playwright";
import { readFrames } from "./_terminal-resize.adapter.ts";

const WAIT_MS = 15_000;
const POLL_MS = 20;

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
    const pending: (ViewportResize | undefined)[] = [];
    socket.on("framesent", ({ payload }) => {
      for (const request of readFrames(payload, sent)) {
        requests.push(request);
        const viewport = requestedViewport(request);
        pending.push(viewport);
        if (viewport !== undefined) {
          viewportResizes.push(viewport);
        }
      }
    });
    socket.on("framereceived", ({ payload }) => {
      for (const reply of readFrames(payload, received)) {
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

export { observeTerminalSizes, readRenderedGrid, waitForCurrentViewportSize, waitForViewportSize };
