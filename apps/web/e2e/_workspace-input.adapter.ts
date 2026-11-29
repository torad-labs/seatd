import type { Page } from "playwright";
import type { terminalReceipts } from "./_browser-lifecycle.adapter.ts";
import { pasteLiteral, typeMarker } from "./_terminal-journey.adapter.ts";
import {
  applyWorkspaceAction,
  focusWorkspacePane,
  waitForPane,
  workspaceAction,
} from "./_workspace-journey.adapter.ts";

const PASTE_LINES = 700;
const FILLER = "paste padding padding padding\n";
const CAT_PROGRAM = `stty -echo
printf '\\033[?2004hINPUT_CAT_READY\\r\\n'
exec /bin/cat`;

async function createInputWorkspace(
  page: Page,
  options: { readonly seat: string; readonly shell: string },
): Promise<void> {
  await workspaceAction(page, "New workspace");
  await page.getByLabel("Name", { exact: true }).fill("Input ownership");
  await page.getByRole("combobox", { name: "Existing seat", exact: true }).selectOption(options.shell);
  await applyWorkspaceAction(page);
  await workspaceAction(page, "Split right", { menu: "pane-menu" });
  await page.getByRole("combobox", { name: "Existing seat", exact: true }).selectOption(options.seat);
  await applyWorkspaceAction(page);
  await waitForPane(page, options.seat, { marker: "INPUT_CAT_READY" });
  await workspaceAction(page, "New window");
  await page.getByLabel("Name", { exact: true }).fill("Elsewhere");
  await page.getByRole("combobox", { name: "Existing seat", exact: true }).selectOption(options.shell);
  await applyWorkspaceAction(page);
}

async function focusDuringPaste(
  page: Page,
  options: {
    readonly seat: string;
    readonly shell: string;
    readonly receipts: Awaited<ReturnType<typeof terminalReceipts>>;
  },
): Promise<void> {
  await focusWorkspacePane(page, options.seat);
  const pending = options.receipts.hold({ verb: "write", seat: options.seat });
  await pasteLiteral(page, `OWNED_START\n${FILLER.repeat(PASTE_LINES)}OWNED_END\n`);
  await pending.waitForReply();
  await page.getByRole("tab", { name: "Elsewhere", exact: true }).click();
  await focusWorkspacePane(page, options.shell);
  const marker = await typeMarker(page);
  await waitForPane(page, options.shell, { marker });
  pending.release();
  await page.getByRole("tab", { name: "main", exact: true }).click();
  await waitForPane(page, options.seat, { marker: "OWNED_END" });
  await focusWorkspacePane(page, options.shell);
}

async function removeDuringPaste(
  page: Page,
  options: {
    readonly seat: string;
    readonly shell: string;
    readonly receipts: Awaited<ReturnType<typeof terminalReceipts>>;
  },
): Promise<void> {
  await focusWorkspacePane(page, options.seat);
  const pending = options.receipts.hold({ verb: "write", seat: options.seat });
  await pasteLiteral(page, `REMOVED_START\n${FILLER.repeat(PASTE_LINES)}REMOVED_END\n`);
  await pending.waitForReply();
  await workspaceAction(page, "Remove pane", { menu: "pane-menu" });
  await applyWorkspaceAction(page);
  await focusWorkspacePane(page, options.shell);
  const marker = await typeMarker(page);
  await waitForPane(page, options.shell, { marker });
}

export { CAT_PROGRAM, createInputWorkspace, focusDuringPaste, removeDuringPaste };
