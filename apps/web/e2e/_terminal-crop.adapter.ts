import type { Page } from "playwright";
import { waitForTerminal, waitForVisibleCellPosition } from "./_terminal-journey.adapter.ts";

const TARGET_TEXT = "TARGET";

// A real terminal application chooses one canonical item and reports whether each click hits it.
// Both axes exceed the small viewer; the target remains visible through cursor-following crops.
const CROP_PROBE = `import os, re, select, termios, tty
original = termios.tcgetattr(0)
def output(text):
    os.write(1, text.encode())
def receive():
    data = os.read(0, 4096)
    while select.select([0], [], [], 0.05)[0]:
        data += os.read(0, 4096)
    return data
PRESS = re.compile(rb"\\x1b\\[<0;(\\d+);(\\d+)M|\\x1b\\[M ([\\x00-\\xff])([\\x00-\\xff])")
REPORT = re.compile(rb"\\x1b\\[(<[\\d;]*[Mm]|M[\\x00-\\xff]{3})")
def press():
    # On a loaded host a click's release can come in a later read than its press; only a press is a click.
    data = b""
    while True:
        data += receive()
        match = PRESS.search(data)
        if match and match[1]:
            return int(match[1]), int(match[2])
        if match:
            return match[3][0] - 32, match[4][0] - 32
tty.setraw(0)
try:
    output("\\r\\nCROP_READY\\r\\n")
    receive()
    width, height = os.get_terminal_size(0)
    x, y = width - 10, height - 2
    def paint(label, row):
        output(f"\\x1b[{row};{max(1, width - 50)}H{label}\\x1b[K")
        output(f"\\x1b[{y};{x}H\\x1b[32mTARGET\\x1b[0m\\x1b[{height};{width}H")
    output("\\x1b[?1000h\\x1b[?1006h\\x1b[2J")
    paint(f"GRID_PROOF={width},{height}", height - 3)
    for index, label in enumerate(["SGR_SMALL_OK", "SGR_LARGE_OK", "LEGACY_SMALL_OK"]):
        if index == 2:
            output("\\x1b[?1006l")
            paint("LEGACY_READY", height - 6)
        col, row = press()
        result = label if (x <= col < x + 6 and row == y) else f"WRONG={col},{row} EXPECT={x},{y}"
        paint(result, height - 4 - index)
    output("\\x1b[?1000l\\x1b[?1006l")
    paint("CROP_DONE", height - 7)
    # The screen stays as it is until the test's q: a late release must not end the probe while it is read.
    data = b""
    while b"q" not in REPORT.sub(b"", data):
        data += receive()
finally:
    termios.tcsetattr(0, termios.TCSANOW, original)
`;

export async function startCropProbe(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  await page.keyboard.type(`python3 -u -c "exec(__import__('base64').b64decode('${btoa(CROP_PROBE)}'))"`);
  await page.getByRole("button", { name: "Enter", exact: true }).click();
  await waitForTerminal(page, "CROP_READY");
}

export async function clickCropTarget(page: Page, afterPaint?: string): Promise<void> {
  await page.bringToFront();
  if (afterPaint !== undefined) {
    await waitForTerminal(page, afterPaint);
  }
  const position = await waitForVisibleCellPosition(page, TARGET_TEXT);
  // Focus and paint can recreate text spans without moving the cell. Click the stable input surface.
  await page.locator("#terminal .xterm-screen").click({ position });
}
