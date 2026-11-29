import { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Page, WebSocketRoute } from "playwright";
import { waitForTerminal } from "./_terminal-journey.adapter.ts";

type WireMessage = Parameters<WebSocketRoute["send"]>[0];
const WAIT_MS = 15_000;
const POLL_MS = 20;
const TARGET = /^TARGET$/u;
const TARGET_X = 2;
const TARGET_Y = 4;
const encoder = new TextEncoder();

const RESIZE_PROBE = `import os, re, signal, termios, tty
original = termios.tcgetattr(0)
keys = presses = wrong = 0
status = "RESIZE_PROBE_READY"
target = 61
def paint():
    global target
    width, height = os.get_terminal_size(0)
    target = min(61, width - 6)
    text = "\\x1b[2J\\x1b[1;1H" + "A" * (target - 1) + "\\x1b[32mTARGET\\x1b[0m"
    text += "\\x1b[4;1H" + status + "\\x1b[3;1H"
    os.write(1, text.encode())
def resized(signum, frame):
    paint()
tty.setraw(0)
signal.signal(signal.SIGWINCH, resized)
try:
    os.write(1, b"\\x1b[?1000h\\x1b[?1006h")
    paint()
    pending = b""
    running = True
    while running:
        pending += os.read(0, 4096)
        while pending:
            if pending.startswith(b"\\x1b"):
                match = re.match(rb"\\x1b\\[<(\\d+);(\\d+);(\\d+)([Mm])", pending)
                if not match:
                    break
                pending = pending[match.end():]
                if match[1] == b"0" and match[4] == b"M":
                    presses += 1
                    col, row = int(match[2]), int(match[3])
                    if target <= col < target + 6 and row == 1:
                        status = f"GOOD MOUSE={presses} WRONG={wrong}"
                    else:
                        wrong += 1
                        status = f"BAD MOUSE={presses} WRONG={wrong}"
                    paint()
                continue
            key, pending = pending[0], pending[1:]
            if key == ord("o"):
                status = "OLD_SNAPSHOT"
                paint()
            elif key == ord("q"):
                keys += 1
                status = f"KEYS={keys} MOUSE={presses} WRONG={wrong}"
                paint()
            elif key == ord("e"):
                running = False
                break
finally:
    os.write(1, b"\\x1b[?1000l\\x1b[?1006l")
    termios.tcsetattr(0, termios.TCSANOW, original)
`;

async function until(read: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!read() && Date.now() < deadline) {
    await Bun.sleep(POLL_MS);
  }
  if (!read()) {
    throw new Error(`No ${description} reached the browser transport.`);
  }
}

function isRecord(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readFrames(message: WireMessage, decoder: FrameDecoder): JsonValue[] {
  let bytes: Uint8Array = encoder.encode("");
  if (typeof message === "string") {
    bytes = encoder.encode(message);
  } else {
    bytes = message;
  }
  return decoder.push(bytes).frames.flatMap((frame) => {
    if (frame.kind === "payload") {
      return [frame.payload];
    }
    return [];
  });
}

interface DelayedMessage {
  readonly receiver: WebSocketRoute;
  readonly message: WireMessage;
}

/** Delay genuine messages while preserving all request and output ordering within each connection. */
async function delayResizeAndPaint(page: Page): Promise<{
  arm(): void;
  waitForOldPaint(): Promise<void>;
  waitForResize(): Promise<void>;
  releasePaint(): void;
  releaseResize(): void;
}> {
  const requests: DelayedMessage[] = [];
  const output: DelayedMessage[] = [];
  let shouldHoldResize = false;
  let shouldHoldPaint = false;
  let isRequestHeld = false;
  let isOutputHeld = false;
  await page.routeWebSocket("**/api/terminal", (browser) => {
    const upstream = browser.connectToServer();
    const sent = new FrameDecoder();
    const received = new FrameDecoder();
    browser.onMessage((message) => {
      const values = readFrames(message, sent);
      if (shouldHoldResize && values.some((value) => isRecord(value) && value.verb === "resize")) {
        isRequestHeld = true;
      }
      if (isRequestHeld) {
        requests.push({ receiver: upstream, message });
      } else {
        upstream.send(message);
      }
    });
    upstream.onMessage((message) => {
      const values = readFrames(message, received);
      if (
        shouldHoldPaint &&
        values.some(
          (value) => isRecord(value) && typeof value.data === "string" && value.data.includes("OLD_SNAPSHOT"),
        )
      ) {
        isOutputHeld = true;
      }
      if (isOutputHeld) {
        output.push({ receiver: browser, message });
      } else {
        browser.send(message);
      }
    });
  });
  return {
    arm(): void {
      shouldHoldResize = true;
      shouldHoldPaint = true;
    },
    waitForOldPaint: () => until(() => output.length > 0, "queued old-grid paint"),
    waitForResize: () => until(() => requests.length > 0, "delayed resize request"),
    releasePaint(): void {
      shouldHoldPaint = false;
      isOutputHeld = false;
      for (const queued of output.splice(0)) {
        queued.receiver.send(queued.message);
      }
    },
    releaseResize(): void {
      shouldHoldResize = false;
      isRequestHeld = false;
      for (const queued of requests.splice(0)) {
        queued.receiver.send(queued.message);
      }
    },
  };
}

async function startResizeProbe(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  await page.keyboard.type(`python3 -u -c "exec(__import__('base64').b64decode('${btoa(RESIZE_PROBE)}'))"`);
  await page.getByRole("button", { name: "Enter", exact: true }).click();
  await waitForTerminal(page, "RESIZE_PROBE_READY");
}

async function readTargetPosition(page: Page): Promise<{ x: number; y: number; rowOffset: number }> {
  const target = await page.locator("#terminal .xterm-rows span").filter({ hasText: TARGET }).boundingBox();
  const screen = await page.locator("#terminal .xterm-screen").boundingBox();
  if (target === null || screen === null) {
    throw new Error("The application target has no rendered screen position.");
  }
  return { x: target.x + TARGET_X, y: target.y + TARGET_Y, rowOffset: target.y - screen.y };
}

export { delayResizeAndPaint, readTargetPosition, startResizeProbe };
