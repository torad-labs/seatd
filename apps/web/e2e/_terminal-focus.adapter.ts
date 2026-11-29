import type { Page } from "playwright";
import { pasteLiteral, waitForTerminal } from "./_terminal-journey.adapter.ts";
import { terminalText } from "./_terminal-modes.adapter.ts";

// A real raw-mode application reports focus notifications separately from the user's bytes.
const FOCUS_PROBE = `import os, termios, tty
original = termios.tcgetattr(0)
pending = b""
counts = {b"I": 0, b"O": 0}
active = False
def output(text):
    os.write(1, (text + "\\r\\n").encode())
def next_key():
    global pending
    while True:
        if not pending:
            pending = os.read(0, 4096)
        if pending.startswith(b"\\x1b"):
            while len(pending) < 3:
                pending += os.read(0, 4096)
            kind = pending[2:3]
            if pending[:2] == b"\\x1b[" and kind in counts:
                counts[kind] += 1
                prefix = "FOCUS" if active else "BOOT_FOCUS"
                label = prefix + ("_IN" if kind == b"I" else "_OUT")
                output(f"{label}_{counts[kind]}")
                pending = pending[3:]
                continue
        key, pending = pending[:1], pending[1:]
        return key
tty.setraw(0)
try:
    os.write(1, b"\\x1b[?2004l\\x1b[?1004h")
    output("FOCUS_READY")
    next_key()
    counts = {b"I": 0, b"O": 0}
    active = True
    output("FOCUS_BASELINE")
    for label in ["CTRL_FROM_BLUR", "PLAIN_AFTER_CTRL", "CTRL_AFTER_BLUR", "PLAIN_FINAL", "CANCELLED_CTRL"]:
        key = next_key()
        output(label + "=" + key.hex() + f" IN={counts[b'I']} OUT={counts[b'O']}")
    output("LITERAL_PASTE_READY")
    for label in ["LITERAL_FIRST", "LITERAL_TWO", "LITERAL_OUT"]:
        while len(pending) < 3:
            pending += os.read(0, 3 - len(pending))
        data, pending = pending[:3], pending[3:]
        output(label + "=" + data.hex())
    output("FOCUS_AFTER_PASTE_READY")
    key = next_key()
    output("FOCUS_AFTER_PASTE=" + key.hex() + f" IN={counts[b'I']} OUT={counts[b'O']}")
finally:
    os.write(1, b"\\x1b[?1004l")
    termios.tcsetattr(0, termios.TCSANOW, original)
`;

export async function startFocusProbe(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  await page.keyboard.type(`python3 -u -c "exec(__import__('base64').b64decode('${btoa(FOCUS_PROBE)}'))"`);
  await page.getByRole("button", { name: "Enter", exact: true }).click();
  await waitForTerminal(page, "FOCUS_READY");
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  await page.keyboard.type("_");
  await waitForTerminal(page, "FOCUS_BASELINE");
}

export async function focusAway(page: Page, marker: string): Promise<void> {
  await page.locator("#seat-filter").click();
  await waitForTerminal(page, marker);
}

export async function ctrlLetter(
  page: Page,
  options: { readonly letter: string; readonly focus: string; readonly label: string },
): Promise<string> {
  await page.getByRole("button", { name: "Ctrl", exact: true }).click();
  await waitForTerminal(page, options.focus);
  await page.keyboard.type(options.letter);
  return await terminalText(page, options.label);
}

export async function pasteFocusProbe(page: Page): Promise<readonly string[]> {
  await waitForTerminal(page, "LITERAL_PASTE_READY");
  const receipts: string[] = [];
  for (const [text, marker] of [
    ["\u001b[I", "LITERAL_FIRST="],
    ["\u001b[I", "LITERAL_TWO="],
    ["\u001b[O", "LITERAL_OUT="],
  ] as const) {
    await pasteLiteral(page, text);
    receipts.push(await terminalText(page, marker));
  }
  await waitForTerminal(page, "FOCUS_AFTER_PASTE_READY");
  await focusAway(page, "FOCUS_OUT_6");
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  await waitForTerminal(page, "FOCUS_IN_6");
  await page.keyboard.type("q");
  receipts.push(await terminalText(page, "FOCUS_AFTER_PASTE="));
  return receipts;
}
