import type { Page } from "playwright";
import { waitForTerminal } from "./_terminal-journey.adapter.ts";
import { type observeTerminalSizes, waitForCurrentViewportSize } from "./_terminal-size.adapter.ts";

const MOUSE_X = 30;
const MOUSE_Y = 30;
const UTF8_VIEWPORT = { width: 1900, height: 2300 };
// Both axes are at least 96 to distinguish UTF-8 from legacy, and distinct to catch swapped axes.
const UTF8_CELL = { col: 161, row: 110 };
const CELL_CENTRE = 0.5;
// XTerm 1000/1005: CSI M, left press (32) or release (35), then UTF-8 for each 1-based coordinate + 32.
// 161 + 32 = U+00C1 (C3 81); 110 + 32 = U+008E (C2 8E).
const UTF8_COORDINATES = "c381c28e";
const UTF8_MOUSE_REPORT = `1b5b4d20${UTF8_COORDINATES}1b5b4d23${UTF8_COORDINATES}`;

// This is a terminal application, entered through the same browser keyboard as any command.
// It reports what the PTY actually receives, rather than inspecting xterm or browser internals.
// Each step reads until its bytes hold the whole message it waits for, never until a pause: a click is two writes, and
// on a loaded host its release came after the probe had printed the press alone (macos-latest, run 45720489287). A
// message that never comes leaves its step waiting, and the test's deadline reports it. An arrow in either cursor mode,
// and a click as SGR or in its step's legacy encoding, ends the step, so wrong bytes are printed and fail the assertion.
const MODE_PROBE = `import os, re, termios, tty
original = termios.tcgetattr(0)
CURSOR = re.compile(rb"\\x1b\\[\\d+;\\d+R")
ARROW = re.compile(rb"\\x1b[O\\[][A-D]")
# A click is a press and a release, each SGR or CSI M with a button and two coordinates: bytes (1000) or UTF-8 (1005).
CLICK = re.compile(rb"\\x1b\\[<\\d+;\\d+;\\d+[Mm]|\\x1b\\[M[\\x00-\\xff]{3}")
UTF8_CLICK = re.compile(rb"\\x1b\\[<\\d+;\\d+;\\d+[Mm]|\\x1b\\[M[\\x00-\\x7f](?:[\\x00-\\x7f]|[\\xc2-\\xdf][\\x80-\\xbf]){2}")
def receive(label, message, count=1, data=b""):
    while len(message.findall(data)) < count:
        data += os.read(0, 4096)
    os.write(1, (label + "=" + data.hex() + "\\r\\n").encode())
tty.setraw(0)
try:
    os.write(1, b"\\x1b[6n")
    receive("QUERY_REPLY", CURSOR)
    os.write(1, b"\\x1b[?1h\\x1b=\\x1b[?1000h\\x1b[?1006h\\r\\nAPP_READY\\r\\n")
    os.write(1, b"." * 40000 + b"\\r\\nREPLAY_EVICTED\\r\\n")
    receive("APP_KEY", ARROW)
    receive("APP_TOUCH", ARROW)
    receive("APP_MOUSE", CLICK, 2)
    os.write(1, b"\\x1b[?1006l\\r\\nBINARY_READY\\r\\n")
    receive("APP_BINARY", CLICK, 2)
    os.write(1, b"\\x1b[?1005h\\r\\nUTF8_READY\\r\\n")
    query = 0
    first = os.read(0, 1)
    while first == b"g":
        query += 1
        cols, rows = os.get_terminal_size(0)
        os.write(1, f"\\r\\nUTF8_GRID_{query}={cols}x{rows};\\r\\n".encode())
        first = os.read(0, 1)
    receive("APP_UTF8", UTF8_CLICK, 2, first)
    os.write(1, b"\\x1b[?1005l")
    os.write(1, b"\\x1b[?1l\\x1b>\\x1b[?1000l\\x1b[?1006l\\r\\nNORMAL_READY\\r\\n")
    receive("NORMAL_KEY", ARROW)
    receive("NORMAL_TOUCH", ARROW)
    # With mouse reporting off a click sends nothing, so the step's message is the n the test types after it.
    receive("NORMAL_MOUSE", re.compile(rb"n"))
finally:
    termios.tcsetattr(0, termios.TCSANOW, original)
`;

export async function startModeProbe(page: Page): Promise<void> {
  try {
    await page.getByRole("button", { name: "Keyboard", exact: true }).click();
    await page.keyboard.type(`python3 -u -c "exec(__import__('base64').b64decode('${btoa(MODE_PROBE)}'))"`);
    await page.getByRole("button", { name: "Enter", exact: true }).click();
    await waitForTerminal(page, "REPLAY_EVICTED");
  } catch (cause) {
    const notice = await page.locator("#notice").textContent();
    throw new Error(`Mode probe did not start: ${notice}`, { cause });
  }
}

export async function clickTerminal(page: Page, x = MOUSE_X): Promise<void> {
  await page.locator("#terminal .xterm-screen").click({ position: { x, y: MOUSE_Y } });
}

export async function clickUtf8Mouse(
  page: Page,
  receipts: ReturnType<typeof observeTerminalSizes>,
): Promise<void> {
  await waitForTerminal(page, "UTF8_READY");
  const since = receipts.viewportResizes.length;
  await page.setViewportSize(UTF8_VIEWPORT);
  let queried: { cols: number; rows: number } | undefined;
  let query = 0;
  const size = await waitForCurrentViewportSize(receipts, since, async (accepted) => {
    if (queried !== accepted) {
      // Ask the PTY after the ack, so its fresh output is drawn behind that ack's queued repaint.
      await page.keyboard.type("g");
      queried = accepted;
      query += 1;
      return false;
    }
    const marker = `UTF8_GRID_${query}=${accepted.cols}x${accepted.rows};`;
    const text = await page.locator("#terminal .xterm-rows").textContent();
    return text?.includes(marker) === true;
  });
  const { col, row } = UTF8_CELL;
  if (col > size.cols || row > size.rows) {
    throw new Error(
      `The acknowledged ${size.cols} by ${size.rows} grid does not contain UTF-8 mouse cell (${col}, ${row}).`,
    );
  }
  const screen = await page.locator("#terminal .xterm-screen").boundingBox();
  if (screen === null) {
    throw new Error("The terminal screen has no box to click in.");
  }
  await page.mouse.click(
    screen.x + ((col - CELL_CENTRE) * screen.width) / size.cols,
    screen.y + ((row - CELL_CENTRE) * screen.height) / size.rows,
  );
}

export async function terminalText(page: Page, marker: string): Promise<string> {
  await waitForTerminal(page, marker);
  return (await page.locator("#terminal .xterm-rows").textContent()) ?? "";
}

export { UTF8_MOUSE_REPORT };
