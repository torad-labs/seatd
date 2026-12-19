import { beforeAll, expect, test } from "@seatd/host/_seated-tests";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { chromium } from "playwright";
import { journeyContexts } from "./_browser-lifetime.adapter.ts";
import { startBrowserWorld } from "./_browser-world.adapter.ts";
import { clickCropTarget } from "./_terminal-crop.adapter.ts";
import { waitForTerminal } from "./_terminal-journey.adapter.ts";
import { delayResizeAndPaint, readTargetPosition, startResizeProbe } from "./_terminal-resize.adapter.ts";
import { readRenderedGrid } from "./_terminal-size.adapter.ts";

const FIXTURE_TIMEOUT_MS = 300_000;
const JOURNEY_TIMEOUT_MS = 90_000;
const HTTP_OK = 200;
const MAX_NARROW_COLUMNS = 60;
const RESIZED_DIMENSIONS = /^\d{2} × /u;
let world: Awaited<ReturnType<typeof startBrowserWorld>> | undefined;

beforeAll(async () => {
  world = await startBrowserWorld();
}, FIXTURE_TIMEOUT_MS);
const newBrowserContext = journeyContexts(
  chromium,
  async () => {
    await world?.stop();
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "local reflow and a delayed older paint cannot send a wrong target, while typed keys and fresh clicks survive",
  async () => {
    if (world === undefined) {
      throw new Error("The isolated compiled browser fixture did not start.");
    }
    const context = await newBrowserContext({ viewport: { width: 1200, height: 800 } });
    const page = await context.newPage();
    const delayed = await delayResizeAndPaint(page);
    try {
      const response = await page.goto(world.invitations.control);
      expect(response, "control navigation response").not.toBeNull();
      expect(response?.status()).toBe(HTTP_OK);
      await startResizeProbe(page);
      const before = await readTargetPosition(page);
      delayed.arm();
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await page.keyboard.type("o");
      await delayed.waitForOldPaint();
      await page.setViewportSize({ width: 500, height: 800 });
      await delayed.waitForResize();
      expect((await readRenderedGrid(page)).cols).toBeLessThan(MAX_NARROW_COLUMNS);
      const reflowed = await readTargetPosition(page);
      expect(reflowed.rowOffset).toBeGreaterThan(before.rowOffset);
      await clickCropTarget(page);
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await page.keyboard.type("q");
      delayed.releasePaint();
      await waitForTerminal(page, "OLD_SNAPSHOT");
      // The older complete paint must not release the new grid's invalidation, even at a blank cell.
      await page.mouse.click(reflowed.x, reflowed.y);
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await page.keyboard.type("q");
      delayed.releaseResize();
      await page.locator("#dimensions").filter({ hasText: RESIZED_DIMENSIONS }).waitFor();
      await waitForTerminal(page, "KEYS=2 MOUSE=0 WRONG=0");
      await clickCropTarget(page);
      await waitForTerminal(page, "GOOD MOUSE=1 WRONG=0");
      expect(await page.locator("#terminal .xterm-rows").textContent()).toContain("GOOD MOUSE=1 WRONG=0");
      expect(await page.locator("#notice").isVisible()).toBe(false);
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await page.keyboard.type("e");
    } finally {
      delayed.releasePaint();
      delayed.releaseResize();
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);

interface Grid {
  readonly cols: number;
  readonly rows: number;
}

interface RelayServer {
  readonly port: number;
  stop(): Promise<void>;
}

const DELAY_TEST_TIMEOUT_MS = 30_000;
const RELAY_WAIT_MS = 5000;
const RELAY_POLL_MS = 10;
const SETTLE_MS = 100;
const OLD_GRID: Grid = { cols: 108, rows: 30 };
const NEW_GRID: Grid = { cols: 40, rows: 30 };
const RELAY_SEAT = "resize-delay";
const WRITE_ONE: JsonValue = { seat: RELAY_SEAT, bytes: "bw==", enc: "base64" };
const WRITE_TWO: JsonValue = { seat: RELAY_SEAT, bytes: "cQ==", enc: "base64" };

function frameBase64(payload: JsonValue): string {
  const encoded = encodeFrame(payload);
  if (!encoded.ok) {
    throw new Error("The test's frame is too large.");
  }
  return btoa(String.fromCharCode(...encoded.value));
}

function resizePayload(grid: Grid): JsonValue {
  return { verb: "resize", args: { seat: RELAY_SEAT, cols: grid.cols, rows: grid.rows } };
}

/**
 * A page that speaks the protocol's frames over a terminal WebSocket, with one button for each frame the test sends.
 * The same-grid resize is the one the app sends a moment after its first paint; the new-grid resize is the viewport's.
 */
function pageHtml(): string {
  const sameResize = frameBase64(resizePayload(OLD_GRID));
  const writeOld = frameBase64({ verb: "write", args: WRITE_ONE });
  const newResize = frameBase64(resizePayload(NEW_GRID));
  const writeNew = frameBase64({ verb: "write", args: WRITE_TWO });
  return `<!doctype html><meta charset="utf-8"><body>
<div id="ready"></div>
<button id="same" type="button">Same resize</button>
<button id="write-old" type="button">Write old</button>
<button id="new" type="button">New resize</button>
<button id="write-new" type="button">Write new</button>
<script>
const socket = new WebSocket("ws://" + location.host + "/api/terminal");
socket.binaryType = "arraybuffer";
function sendBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  socket.send(bytes);
}
socket.onopen = () => { document.getElementById("ready").textContent = "ready"; };
document.getElementById("same").onclick = () => sendBase64("${sameResize}");
document.getElementById("write-old").onclick = () => sendBase64("${writeOld}");
document.getElementById("new").onclick = () => sendBase64("${newResize}");
document.getElementById("write-new").onclick = () => sendBase64("${writeNew}");
</script></body>`;
}

function verbOf(payload: JsonValue): string | undefined {
  if (!isJsonObjectValue(payload)) {
    return undefined;
  }
  const { verb } = payload;
  if (typeof verb === "string") {
    return verb;
  }
  return undefined;
}

/** The server the browser reaches through the delayed route: it records each frame that reaches it, in order. */
interface RelaySocket {
  readonly decoder: FrameDecoder;
}

function startRelayServer(received: string[]): RelayServer {
  const server = Bun.serve<RelaySocket>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request: Request, self: Bun.Server<RelaySocket>): Response | undefined {
      if (new URL(request.url).pathname !== "/api/terminal") {
        return new Response(pageHtml(), { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (!self.upgrade(request, { data: { decoder: new FrameDecoder() } })) {
        return new Response("upgrade required", { status: 400 });
      }
    },
    websocket: {
      message(socket: Bun.ServerWebSocket<RelaySocket>, message: string | Uint8Array): void {
        if (typeof message === "string") {
          return;
        }
        for (const frame of socket.data.decoder.push(message).frames) {
          if (frame.kind === "payload") {
            const verb = verbOf(frame.payload);
            if (verb !== undefined) {
              received.push(verb);
            }
          }
        }
      },
    },
  });
  return { port: server.port ?? 0, stop: (): Promise<void> => server.stop(true) };
}

async function until(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + RELAY_WAIT_MS;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${String(RELAY_WAIT_MS)} ms waiting for ${description}`);
    }
    await Bun.sleep(RELAY_POLL_MS);
  }
}

test(
  "a resize of the grid the browser already asked for delays nothing, and the viewport's resize holds the keys after it",
  async () => {
    const received: string[] = [];
    const server = startRelayServer(received);
    const context = await newBrowserContext();
    const page = await context.newPage();
    const delayed = await delayResizeAndPaint(page);
    try {
      await page.goto(`http://127.0.0.1:${String(server.port)}/`);
      await page.locator("#ready").filter({ hasText: "ready" }).waitFor();
      await page.getByRole("button", { name: "Same resize", exact: true }).click();
      await until(() => received.join(",") === "resize", "the first resize to reach the server");
      delayed.arm();
      await page.getByRole("button", { name: "Same resize", exact: true }).click();
      await page.getByRole("button", { name: "Write old", exact: true }).click();
      await until(
        () => received.join(",") === "resize,resize,write",
        "the key written after a same-grid resize",
      );
      expect(received).toEqual(["resize", "resize", "write"]);
      await page.getByRole("button", { name: "New resize", exact: true }).click();
      await delayed.waitForResize();
      await page.getByRole("button", { name: "Write new", exact: true }).click();
      await Bun.sleep(SETTLE_MS);
      expect(received).toEqual(["resize", "resize", "write"]);
      delayed.releaseResize();
      await until(
        () => received.join(",") === "resize,resize,write,resize,write",
        "the held resize and write",
      );
      expect(received).toEqual(["resize", "resize", "write", "resize", "write"]);
    } finally {
      delayed.releasePaint();
      delayed.releaseResize();
      await context.close();
      await server.stop();
    }
  },
  DELAY_TEST_TIMEOUT_MS,
);
