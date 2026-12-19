import { ofThisPlatform } from "@seatd/host/_platform-tests";
import type { WebSocket as BrowserSocket, Page } from "playwright";

const STREAM_ENDED = /^Stream ended$/u;
const CELL_POSITION_TIMEOUT_MS = 15_000;
/** The program the seat's shell runs to receive a paste: it asks for bracketed paste on every platform. */
const PASTE_RECEIVER = `${import.meta.dir}/_paste-receiver-program.ts`;

/**
 * The keys that paste the clipboard in the browser: Ctrl+Shift+V on Linux, since terminals reserve Ctrl+V for
 * literal-next, and Cmd+V on macOS, which a terminal never takes for itself.
 */
const PASTE_KEYS = ofThisPlatform({ linux: ["Control", "Shift"], darwin: ["Meta"] });

async function pressPaste(page: Page): Promise<void> {
  for (const key of PASTE_KEYS) {
    await page.keyboard.down(key);
  }
  await page.keyboard.press("KeyV");
  for (const key of PASTE_KEYS.toReversed()) {
    await page.keyboard.up(key);
  }
}

/**
 * Where a visible cell sits: its centre relative to the xterm screen, and its top-left in page coordinates, read in
 * one measurement because the DOM row spans are disposable and a later query can miss the span the wait saw.
 */
interface VisibleCell {
  readonly x: number;
  readonly y: number;
  readonly left: number;
  readonly top: number;
  readonly screenTop: number;
}

export async function visibleText(page: Page): Promise<string> {
  await page.getByRole("button", { name: "History", exact: true }).click();
  await page.locator("#history-state").filter({ hasText: "Retained history" }).waitFor();
  const text = (await page.locator("#history-text").textContent()) ?? "";
  await page.getByRole("button", { name: "Close", exact: true }).click();
  return text;
}

/** The terminal's visible rows as text, at most `limit` characters: what a failed wait quotes back. */
export async function terminalText(page: Page, limit: number): Promise<string> {
  return await page.evaluate((max: number) => {
    const rows = document.querySelector("#terminal .xterm-rows");
    if (rows === null) {
      return "(no terminal rows)";
    }
    return (rows.textContent ?? "").slice(0, max);
  }, limit);
}

export async function typeMarker(page: Page): Promise<string> {
  await page.bringToFront();
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  const suffix = String(Date.now());
  const marker = `REMOTE_CONFIRMED_${suffix}`;
  await page.keyboard.type(`printf 'REMOTE_CONFIRMED_%s\\n' '${suffix}'`);
  await page.getByRole("button", { name: "Enter", exact: true }).click();
  return marker;
}

/**
 * Waits for the terminal to draw `marker` as an event: the page checks its rows each time the document changes, so
 * the wait ends when xterm draws the text and has no time bound of its own, and the test's timeout bounds a failure.
 * A fixed bound failed on a loaded host: Playwright's 30 s default at 22:34 CT on November 17, 2026, while a seat's
 * first line took longer to start and draw. xterm draws a space as a no-break space, so whitespace is compared as one
 * space, as Playwright's text matching does.
 */
export async function waitForTerminal(page: Page, marker: string): Promise<void> {
  try {
    await page.evaluate(
      (text: string) =>
        new Promise<void>((resolve) => {
          const isDrawn = (): boolean =>
            (document.querySelector("#terminal .xterm-rows")?.textContent ?? "")
              .replace(/\s+/gu, " ")
              .includes(text);
          if (isDrawn()) {
            resolve();
            return;
          }
          const observer = new MutationObserver(() => {
            if (isDrawn()) {
              observer.disconnect();
              resolve();
            }
          });
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        }),
      marker,
    );
  } catch (cause) {
    if (Bun.env.SEATD_WEB_TEST_SCREENSHOT !== undefined) {
      await page.screenshot({ path: Bun.env.SEATD_WEB_TEST_SCREENSHOT, fullPage: true });
    }
    throw new Error(`Terminal did not display ${marker}: ${await page.locator("body").textContent()}`, {
      cause,
    });
  }
}

export async function pasteLiteral(page: Page, text: string): Promise<void> {
  await page.evaluate(async (value: string) => {
    await navigator.clipboard.writeText(value);
  }, text);
  await pressPaste(page);
}

/**
 * Starts `command` in the seat's shell from the control mode's Keyboard button: the command is pasted in one stretch
 * from the clipboard, not typed key by key, and Enter is the control's own Enter. A probe's command is about 2,400
 * characters, and typing it one key at a time took most of the seconds these journeys spent on a loaded host; the
 * shell's line editor receives the same bytes either way. Keys are still typed one at a time by the other journeys and
 * by the short presses these journeys make afterwards.
 */
export async function runCommand(page: Page, command: string): Promise<void> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  await pasteLiteral(page, command);
  await page.getByRole("button", { name: "Enter", exact: true }).click();
}

/**
 * Pastes two lines into a receiver that asked for bracketed paste, and proves the paste arrived bracketed: the lines
 * are shown and nothing runs until Enter. The receiver is a Bun program the seat's shell starts, not the shell's own
 * line editor, since macOS's /bin/bash is 3.2 and has no bracketed paste.
 */
export async function pasteCommands(page: Page): Promise<{ marker: string; before: string }> {
  const suffix = String(Date.now());
  const marker = `PASTE_CONFIRMED_${suffix}`;
  const ready = `PASTE_READY_${suffix}`;
  const enabled = `PASTE_ENABLED_${suffix}`;
  const text = `printf 'PASTE_CONFIRMED_%s\\n' '${suffix}'\n# ${ready}`;
  await page.bringToFront();
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  await page.keyboard.type(`'${process.execPath}' '${PASTE_RECEIVER}' '${suffix}'`);
  await page.getByRole("button", { name: "Enter", exact: true }).click();
  await waitForTerminal(page, enabled);
  await page.evaluate(async (value: string) => {
    await navigator.clipboard.writeText(value);
  }, text);
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  const hasFocus = await page
    .locator(".xterm-helper-textarea")
    .evaluate((element) => element === document.activeElement);
  if (clipboard !== text || !hasFocus) {
    throw new Error(
      `Clipboard setup failed: matching text=${clipboard === text}, terminal focus=${hasFocus}`,
    );
  }
  await pressPaste(page);
  await waitForTerminal(page, ready);
  const before = await visibleText(page);
  await page.getByRole("button", { name: "Enter", exact: true }).click();
  await waitForTerminal(page, marker);
  return { marker, before };
}

export async function endSeat(page: Page, sockets: readonly BrowserSocket[]): Promise<void> {
  const open = sockets.filter((socket) => !socket.isClosed());
  if (open.length === 0) {
    throw new Error("No browser terminal connection is open");
  }
  const closed = Promise.race(open.map((socket) => socket.waitForEvent("close")));
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  await page.keyboard.type("exit");
  await page.getByRole("button", { name: "Enter", exact: true }).click();
  await page.locator("#connection").filter({ hasText: STREAM_ENDED }).waitFor();
  await closed;
}

/** Reads the visible cell's position without retaining its disposable row span. */
export async function waitForVisibleCellPosition(page: Page, text: string): Promise<VisibleCell> {
  return await page.evaluate(
    ({ wanted, timeout }) =>
      new Promise<VisibleCell>((resolve, reject) => {
        let frame = 0;
        const measure = (): { screen: DOMRect | undefined; matches: DOMRect[] } => {
          const screen = document.querySelector("#terminal .xterm-screen");
          return {
            screen: screen?.getBoundingClientRect(),
            matches: [...(screen?.querySelectorAll(".xterm-rows span") ?? [])]
              .filter((span) => span.textContent === wanted)
              .map((span) => span.getBoundingClientRect()),
          };
        };
        const read = (): void => {
          const { screen, matches } = measure();
          const [rect] = matches;
          if (
            screen !== undefined &&
            matches.length === 1 &&
            rect !== undefined &&
            rect.width > 0 &&
            rect.height > 0 &&
            rect.top >= screen.top &&
            rect.bottom <= screen.bottom &&
            rect.left >= screen.left &&
            rect.right <= screen.right
          ) {
            clearTimeout(timer);
            resolve({
              x: rect.left - screen.left + rect.width / 2,
              y: rect.top - screen.top + rect.height / 2,
              left: rect.left,
              top: rect.top,
              screenTop: screen.top,
            });
            return;
          }
          frame = requestAnimationFrame(read);
        };
        const timer = setTimeout(() => {
          cancelAnimationFrame(frame);
          const rows = [...document.querySelectorAll("#terminal .xterm-rows > div")]
            .map((row, index) => ({ row: index + 1, text: row.textContent.trim() }))
            .filter((row) => row.text.includes(wanted));
          reject(
            new Error(
              `Expected one fully visible ${wanted} span; saw ${JSON.stringify({ ...measure(), rows })}`,
            ),
          );
        }, timeout);
        read();
      }),
    { wanted: text, timeout: CELL_POSITION_TIMEOUT_MS },
  );
}

export type { VisibleCell };
