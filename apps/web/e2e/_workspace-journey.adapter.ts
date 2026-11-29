import type { Locator, Page } from "playwright";

const POLL_MS = 100;
const TIMEOUT_MS = 15_000;
const LIVE_ACTIVITY = /idle|working|waiting|running|unknown/u;

export function workspacePane(page: Page, seat: string): Locator {
  return page.getByRole("region", { name: `Pane ${seat}`, exact: true });
}

export async function waitForPane(
  page: Page,
  seat: string,
  options: { readonly marker: string },
): Promise<void> {
  await workspacePane(page, seat).locator(".xterm-rows").filter({ hasText: options.marker }).waitFor();
}

export async function workspaceAction(
  page: Page,
  name: string,
  options: { readonly menu: string } = { menu: "workspace-menu" },
): Promise<void> {
  const details = page.locator(`#${options.menu}`);
  await details.locator("summary").click();
  await details.getByRole("button", { name, exact: true }).click();
  await page.locator("#workspace-dialog").waitFor();
  await page.locator("#workspace-dialog").getByRole("heading", { name, exact: true }).waitFor();
}

export async function applyWorkspaceAction(page: Page): Promise<void> {
  await page.locator("#workspace-submit").click();
  await page.locator("#workspace-dialog").waitFor({ state: "hidden" });
}

export async function focusWorkspacePane(page: Page, seat: string): Promise<void> {
  await page.getByRole("button", { name: `Focus pane ${seat}`, exact: true }).click();
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
}

export async function waitUntil(read: () => Promise<boolean>, description: string): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await read()) {
      return;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`Workspace did not reach ${description}.`);
}

export async function pairWorkspaceViewer(page: Page, invitation: string): Promise<string> {
  const pairing = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/pair");
  await page.goto(invitation);
  const grant: unknown = await (await pairing).json();
  if (
    typeof grant !== "object" ||
    grant === null ||
    !("credential" in grant) ||
    typeof grant.credential !== "string"
  ) {
    throw new Error("Workspace pairing returned no credential.");
  }
  await page.locator("#activity").filter({ hasText: LIVE_ACTIVITY }).waitFor();
  return grant.credential;
}

export async function enterProgram(
  page: Page,
  options: {
    readonly seat: string;
    readonly argv: readonly string[];
    readonly workDir: string;
    readonly environment?: { readonly name: string; readonly value: string };
  },
): Promise<void> {
  const dialog = page.locator("#workspace-dialog");
  await dialog.getByRole("combobox", { name: "Program source" }).selectOption("new");
  await dialog.getByLabel("Seat name", { exact: true }).fill(options.seat);
  await dialog.getByLabel("Program", { exact: true }).fill(options.argv[0] ?? "");
  await dialog.getByLabel("Working directory", { exact: true }).fill(options.workDir);
  for (const argument of options.argv.slice(1)) {
    await dialog.getByRole("button", { name: "Add argument", exact: true }).click();
    await dialog.getByLabel("Argument", { exact: true }).last().fill(argument);
  }
  if (options.environment !== undefined) {
    await dialog.getByRole("button", { name: "Add environment variable", exact: true }).click();
    await dialog.getByLabel("Variable name", { exact: true }).fill(options.environment.name);
    await dialog.getByLabel("Value", { exact: true }).fill(options.environment.value);
  }
}

export async function screenshotWorkspace(page: Page, state: string): Promise<void> {
  const prefix = Bun.env.SEATD_WORKSPACE_SCREENSHOT_PREFIX;
  if (prefix !== undefined) {
    await page.screenshot({ path: `${prefix}-${state}.png` });
  }
}

export class WorkspaceEvidence {
  readonly failures: string[] = [];
  check(isSatisfied: boolean, description: string): void {
    if (!isSatisfied) {
      this.failures.push(description);
    }
  }
}

export async function inspectPhoneDialog(
  page: Page,
  options: {
    readonly desktop: { readonly width: number; readonly height: number };
    readonly phone: { readonly width: number; readonly height: number };
  },
): Promise<boolean> {
  await page.setViewportSize(options.phone);
  const dialog = await page.locator("#workspace-dialog").boundingBox();
  await screenshotWorkspace(page, "phone-conflict");
  await page.getByLabel("Variable name", { exact: true }).scrollIntoViewIfNeeded();
  const field = await page.getByLabel("Variable name", { exact: true }).boundingBox();
  await screenshotWorkspace(page, "phone-environment");
  await page.setViewportSize(options.desktop);
  return (
    dialog !== null &&
    field !== null &&
    dialog.width <= options.phone.width &&
    field.x + field.width <= options.phone.width
  );
}
