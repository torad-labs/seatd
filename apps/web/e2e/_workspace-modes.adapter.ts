import type { Page } from "playwright";
import type { terminalReceipts } from "./_browser-lifecycle.adapter.ts";
import { pasteLiteral } from "./_terminal-journey.adapter.ts";
import {
  applyWorkspaceAction,
  enterProgram,
  focusWorkspacePane,
  screenshotWorkspace,
  waitForPane,
  workspaceAction,
  workspacePane,
} from "./_workspace-journey.adapter.ts";

const MOUSE_POINT = { x: 30, y: 30 };
const RESIZED_VIEWPORT = { width: 1280, height: 900 };
const APPLICATION_UP = "$'\\EOA'";
const PASTE_START = "$'\\E[200~";
const PASTE_END = "\\E[201~'";
const MOUSE_PREFIX = "$'\\E[<0;";
// Written for bash 3.2, the bash macOS ships: `-n 1 -d ''` reads one byte whatever it is (bash 4's `-N 1`), and a
// timeout is whole seconds (bash 4's `-t .1`). Its first `read` blocks with no end, and bash 3.2 can hold a WINCH
// that lands just before it until it returns. A WINCH delivered or deferred still trips the tripwire: the read returns
// on the next byte, and the test types one ("r", then the click) after the resize. A WINCH bash 3.2 loses outright
// would let the test pass without proving anything, and whether it can lose one here is unmeasured.
const MODE_PROGRAM = `stty raw -echo
trap 'printf "UNEXPECTED_CANONICAL_RESIZE\\r\\n"' WINCH
receive() {
  local bytes part
  IFS= read -r -n 1 -d '' part
  bytes=$part
  while IFS= read -r -n 1 -d '' -t 1 part; do bytes+=$part; done
  printf '\\r\\n%s=%q\\r\\n' "$1" "$bytes"
}
printf '\\033[?1h\\033[?1000h\\033[?1006h\\033[?2004h\\r\\nSPLIT_MODES_READY\\r\\n'
receive APP_KEY
receive APP_TOUCH
receive APP_PASTE
receive APP_AFTER_RESIZE
receive APP_MOUSE
printf '\\033[?1l\\033[?1000l\\033[?1006l\\033[?2004l\\r\\nSPLIT_MODES_DONE\\r\\n'
exec /bin/cat`;

async function launchWorkspaceProbe(page: Page, seat: string): Promise<void> {
  await workspaceAction(page, "New workspace");
  await page.getByLabel("Name", { exact: true }).fill("Modes");
  await applyWorkspaceAction(page);
  await workspaceAction(page, "Split below", { menu: "pane-menu" });
  await enterProgram(page, {
    seat,
    argv: ["/bin/bash", "--noprofile", "--norc", "-c", MODE_PROGRAM],
    workDir: "/tmp",
  });
  await screenshotWorkspace(page, "launch-form");
  await applyWorkspaceAction(page);
  await waitForPane(page, seat, { marker: "SPLIT_MODES_READY" });
}

async function exerciseWorkspaceModes(
  page: Page,
  options: {
    readonly seat: string;
    readonly shell: string;
    readonly receipts: Awaited<ReturnType<typeof terminalReceipts>>;
  },
): Promise<readonly string[]> {
  await focusWorkspacePane(page, options.seat);
  await page.keyboard.press("ArrowUp");
  await waitForPane(page, options.seat, { marker: "APP_KEY=" });
  await page.getByRole("button", { name: "Up arrow", exact: true }).click();
  await waitForPane(page, options.seat, { marker: "APP_TOUCH=" });
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  await pasteLiteral(page, "literal\nsecond line");
  await waitForPane(page, options.seat, { marker: "APP_PASTE=" });
  await resizeWorkspaceProbe(page, options);
  await workspacePane(page, options.seat).locator(".xterm-screen").click({ position: MOUSE_POINT });
  await focusWorkspacePane(page, options.shell);
  await waitForPane(page, options.seat, { marker: "SPLIT_MODES_DONE" });
  const text = (await workspacePane(page, options.seat).locator(".xterm-rows").textContent()) ?? "";
  const failures: string[] = [];
  if (!text.includes(`APP_KEY=${APPLICATION_UP}`)) {
    failures.push("Physical arrow retains application cursor mode in its own pane");
  }
  if (!text.includes(`APP_TOUCH=${APPLICATION_UP}`)) {
    failures.push("Touch arrow retains application cursor mode in its own pane");
  }
  if (!text.includes(`APP_PASTE=${PASTE_START}literal\\nsecond line${PASTE_END}`)) {
    failures.push("The focused pane receives one literal bracketed paste");
  }
  if (!text.includes(`APP_MOUSE=${MOUSE_PREFIX}`)) {
    failures.push("Mouse bytes reach the pane whose acknowledged cells were clicked");
  }
  if (text.includes("UNEXPECTED_CANONICAL_RESIZE")) {
    failures.push("Pane geometry never resizes the program's PTY");
  }
  return failures;
}

async function resizeWorkspaceProbe(
  page: Page,
  options: {
    readonly seat: string;
    readonly shell: string;
    readonly receipts: Awaited<ReturnType<typeof terminalReceipts>>;
  },
): Promise<void> {
  const pending = options.receipts.hold({ verb: "watchResize", seat: options.seat });
  await page.setViewportSize(RESIZED_VIEWPORT);
  await pending.waitForReply();
  await workspacePane(page, options.seat).locator(".xterm-screen").click({ position: MOUSE_POINT });
  await focusWorkspacePane(page, options.shell);
  pending.release();
  await focusWorkspacePane(page, options.seat);
  await page.keyboard.type("r");
  await waitForPane(page, options.seat, { marker: "APP_AFTER_RESIZE=r" });
}

/** Splits the first of two panes while another window is open, and steps through the zoomed window. */
async function exercisePaneOrder(
  page: Page,
  options: { readonly seat: string; readonly shell: string },
): Promise<readonly number[]> {
  const existing = page.getByRole("combobox", { name: "Existing seat", exact: true });
  await workspaceAction(page, "New window");
  await page.getByLabel("Name", { exact: true }).fill("Elsewhere");
  await existing.selectOption(options.shell);
  await applyWorkspaceAction(page);
  await page.getByRole("tab", { name: "Elsewhere", exact: true }).click();
  await page.getByRole("tab", { name: "main", exact: true }).click();
  await focusWorkspacePane(page, options.shell);
  await workspaceAction(page, "Split right", { menu: "pane-menu" });
  await existing.selectOption(options.seat);
  await applyWorkspaceAction(page);
  const listed = page.locator("#pane-select");
  await listed.locator("option").nth(2).waitFor({ state: "attached" });
  await page.locator("#pane-menu summary").click();
  await page.locator("#pane-zoom").click();
  await listed.selectOption({ index: 0 });
  const ids = await Promise.all(
    (await listed.locator("option").all()).map((option) => option.getAttribute("value")),
  );
  const steps: number[] = [];
  for (const _pane of ids) {
    await page.getByRole("button", { name: "Next pane", exact: true }).click();
    steps.push(ids.indexOf(await listed.inputValue()));
  }
  return steps;
}

export { exercisePaneOrder, exerciseWorkspaceModes, launchWorkspaceProbe };
