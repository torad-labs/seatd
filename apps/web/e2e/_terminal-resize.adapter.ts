import { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Page, WebSocketRoute } from "playwright";
import { Observed } from "./_browser-observed.adapter.ts";
import {
  runCommand,
  terminalText,
  waitForTerminal,
  waitForVisibleCellPosition,
} from "./_terminal-journey.adapter.ts";

type WireMessage = Parameters<WebSocketRoute["send"]>[0];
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

/** How long a delayed resize or old paint may take before the wait fails saying what the page showed. */
const RESIZE_WAIT_LIMIT_MS = 60_000;
/** How much of the terminal's text its failed waits quote back. */
const SCREEN_QUOTE_CHARS = 300;

interface DelayedMessage {
  readonly receiver: WebSocketRoute;
  readonly message: WireMessage;
  readonly label: string;
}

interface DelayState {
  readonly requests: DelayedMessage[];
  readonly output: DelayedMessage[];
  readonly observed: Observed;
  lastResizeGrid: string | undefined;
  shouldHoldResize: boolean;
  shouldHoldPaint: boolean;
  isRequestHeld: boolean;
  isOutputHeld: boolean;
}

function verbsOf(values: readonly JsonValue[]): string {
  return values
    .map((value) => {
      if (isRecord(value) && typeof value.verb === "string") {
        return value.verb;
      }
      return "other";
    })
    .join(",");
}

/**
 * The grid a browser `resize` request asks for, or undefined when the message carries no resize. The browser sends a
 * resize of the grid it already has a moment after its first paint; only one asking for another grid carries the
 * viewport change the test delays, so a resize to the same grid must not start the delay and hold the keys behind it.
 */
function resizeGridOf(values: readonly JsonValue[]): string | undefined {
  const frame = values.find((value) => isRecord(value) && value.verb === "resize");
  if (frame === undefined || !isRecord(frame)) {
    return undefined;
  }
  const { args } = frame;
  if (
    args !== undefined &&
    isRecord(args) &&
    typeof args.cols === "number" &&
    typeof args.rows === "number"
  ) {
    return `${String(args.cols)}x${String(args.rows)}`;
  }
  return "resize";
}

/** Holds a request once a resize to a new grid arrives, and every request after it to keep the connection's order. */
function onBrowserMessage(
  state: DelayState,
  upstream: WebSocketRoute,
  values: readonly JsonValue[],
  message: WireMessage,
): void {
  const grid = resizeGridOf(values);
  if (!state.isRequestHeld && grid !== undefined) {
    if (state.shouldHoldResize && grid !== state.lastResizeGrid) {
      state.isRequestHeld = true;
    }
    state.lastResizeGrid = grid;
  }
  if (state.isRequestHeld) {
    state.requests.push({ receiver: upstream, message, label: verbsOf(values) });
    state.observed.changed();
  } else {
    upstream.send(message);
  }
}

/** Holds the paint that carries the old grid's status, and every output message after it to keep their order. */
function onUpstreamMessage(
  state: DelayState,
  browser: WebSocketRoute,
  values: readonly JsonValue[],
  message: WireMessage,
): void {
  if (
    state.shouldHoldPaint &&
    values.some(
      (value) => isRecord(value) && typeof value.data === "string" && value.data.includes("OLD_SNAPSHOT"),
    )
  ) {
    state.isOutputHeld = true;
  }
  if (state.isOutputHeld) {
    state.output.push({ receiver: browser, message, label: "output" });
    state.observed.changed();
  } else {
    browser.send(message);
  }
}

/** What the page shows when a delayed resize or old paint has not come: the held requests and the terminal's text. */
async function delayDetailsOf(page: Page, state: DelayState): Promise<string> {
  const queued = state.requests.map((request) => request.label).join(" | ");
  const held = `held requests [${queued}], held output ${String(state.output.length)}`;
  try {
    const screen = await terminalText(page, SCREEN_QUOTE_CHARS);
    return `${held}, screen ${JSON.stringify(screen)}`;
  } catch (error: unknown) {
    return `${held}, screen unreadable: ${String(error)}`;
  }
}

/** Delay genuine messages while preserving all request and output ordering within each connection. */
async function delayResizeAndPaint(page: Page): Promise<{
  arm(): void;
  waitForOldPaint(): Promise<void>;
  waitForResize(): Promise<void>;
  releasePaint(): void;
  releaseResize(): void;
}> {
  const state: DelayState = {
    requests: [],
    output: [],
    observed: new Observed(),
    lastResizeGrid: undefined,
    shouldHoldResize: false,
    shouldHoldPaint: false,
    isRequestHeld: false,
    isOutputHeld: false,
  };
  await page.routeWebSocket("**/api/terminal", (browser) => {
    const upstream = browser.connectToServer();
    const sent = new FrameDecoder();
    const received = new FrameDecoder();
    browser.onMessage((message) => onBrowserMessage(state, upstream, readFrames(message, sent), message));
    upstream.onMessage((message) =>
      onUpstreamMessage(state, browser, readFrames(message, received), message),
    );
  });
  const details = (): Promise<string> => delayDetailsOf(page, state);
  return {
    arm(): void {
      state.shouldHoldResize = true;
      state.shouldHoldPaint = true;
    },
    waitForOldPaint: () =>
      state.observed.when(() => state.output.length > 0, "queued old-grid paint", {
        limitMs: RESIZE_WAIT_LIMIT_MS,
        details,
      }),
    waitForResize: () =>
      state.observed.when(() => state.requests.length > 0, "delayed resize request", {
        limitMs: RESIZE_WAIT_LIMIT_MS,
        details,
      }),
    releasePaint(): void {
      state.shouldHoldPaint = false;
      state.isOutputHeld = false;
      for (const queued of state.output.splice(0)) {
        queued.receiver.send(queued.message);
      }
    },
    releaseResize(): void {
      state.shouldHoldResize = false;
      state.isRequestHeld = false;
      for (const queued of state.requests.splice(0)) {
        queued.receiver.send(queued.message);
      }
    },
  };
}

async function startResizeProbe(page: Page): Promise<void> {
  await runCommand(page, `python3 -u -c "exec(__import__('base64').b64decode('${btoa(RESIZE_PROBE)}'))"`);
  await waitForTerminal(page, "RESIZE_PROBE_READY");
}

async function readTargetPosition(page: Page): Promise<{ x: number; y: number; rowOffset: number }> {
  // A pasted probe is answered at once, so the first paint of its TARGET span can still be to come when this reads.
  // The position comes from the same measurement as the wait: the row span is disposable, and a later query can miss it.
  const target = await waitForVisibleCellPosition(page, "TARGET");
  return {
    x: target.left + TARGET_X,
    y: target.top + TARGET_Y,
    rowOffset: target.top - target.screenTop,
  };
}

export { delayResizeAndPaint, readTargetPosition, startResizeProbe };
