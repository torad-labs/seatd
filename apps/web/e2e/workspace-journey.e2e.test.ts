import { expect, test } from "@seatd/host/_seated-tests";
import { readCaptureResult } from "@seatd/protocol/verb-capture";
import { chromium } from "playwright";
import { terminalReceipts } from "./_browser-lifecycle.adapter.ts";
import { browserJourney } from "./_browser-lifetime.adapter.ts";
import { gatewayFor } from "./_inspector-world.adapter.ts";
import { visibleText } from "./_terminal-journey.adapter.ts";
import {
  exerciseControlLayout,
  exerciseLiteralConflict,
  exerciseRestoreAndWatch,
  exerciseStop,
  pidOf,
  programHistory,
} from "./_workspace-behavior.adapter.ts";
import { exerciseWorkspaceCapacity } from "./_workspace-capacity.adapter.ts";
import {
  CAT_PROGRAM,
  createInputWorkspace,
  focusDuringPaste,
  removeDuringPaste,
} from "./_workspace-input.adapter.ts";
import {
  focusWorkspacePane,
  inspectPhoneDialog,
  pairWorkspaceViewer,
  waitUntil,
} from "./_workspace-journey.adapter.ts";
import {
  exercisePaneOrder,
  exerciseWorkspaceModes,
  launchWorkspaceProbe,
} from "./_workspace-modes.adapter.ts";

const JOURNEY_TIMEOUT_MS = 180_000;
const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 390, height: 844 };
/** The folder the literal program is launched in, `/tmp`, as the program's own shell finds it: on macOS `/tmp` is a link into `/private`. */
const LAUNCH_FOLDER = new TextDecoder()
  .decode(Bun.spawnSync(["/bin/sh", "-c", "cd /tmp && pwd -P"]).stdout)
  .trim();

const { startedWorld, newBrowserContext } = browserJourney(chromium, JOURNEY_TIMEOUT_MS);

test(
  "maximum pane layouts and all visited windows retain healthy public browser streams",
  async () => {
    const fixture = startedWorld();
    const context = await newBrowserContext({ viewport: DESKTOP });
    try {
      const page = await context.newPage();
      const receipts = await terminalReceipts(page);
      const credential = await pairWorkspaceViewer(page, await fixture.controlInvitation());
      const request = gatewayFor(fixture.origin, credential);
      const beforePid = await pidOf(request, fixture.invitations.seat);
      await exerciseWorkspaceCapacity(page, { request, seat: fixture.invitations.seat, receipts });
      expect(await pidOf(request, fixture.invitations.seat)).toBe(beforePid);
    } finally {
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "split terminals retain independent input, local focus, layouts, phone Watch and reconnect",
  async () => {
    const fixture = startedWorld();
    const catSeat = "workspace-cat";
    await fixture.command(["start", catSeat, "--provider", "/bin/cat", "--work-dir", "/tmp"]);
    const controlContext = await newBrowserContext({ viewport: DESKTOP });
    const phoneContext = await newBrowserContext({
      viewport: PHONE,
      isMobile: true,
      hasTouch: true,
    });
    try {
      const control = await controlContext.newPage();
      const phone = await phoneContext.newPage();
      const errors: string[] = [];
      control.on("pageerror", (error) => errors.push(error.message));
      phone.on("pageerror", (error) => errors.push(error.message));
      const controlCredential = await pairWorkspaceViewer(control, await fixture.controlInvitation());
      const request = gatewayFor(fixture.origin, controlCredential);
      const originalPid = await pidOf(request, fixture.invitations.seat);
      const catPid = await pidOf(request, catSeat);
      expect(await exerciseControlLayout(control, { shell: fixture.invitations.seat, catSeat })).toEqual([]);
      expect(await pidOf(request, catSeat)).toBe(catPid);
      expect(
        await exerciseRestoreAndWatch({
          control,
          phone,
          request,
          origin: fixture.origin,
          invitation: fixture.watchInvitation,
          shell: fixture.invitations.seat,
          catSeat,
          catPid,
        }),
      ).toEqual([]);
      expect(
        await exerciseStop({ control, request, shell: fixture.invitations.seat, catSeat, originalPid }),
      ).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await Promise.all([phoneContext.close(), controlContext.close()]);
      await fixture.command(["stop", catSeat]);
      await fixture.command(["undeclare", catSeat]);
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "a stale layout refuses replay and keeps a literal argv launch reachable and persisted",
  async () => {
    const fixture = startedWorld();
    const context = await newBrowserContext({ viewport: DESKTOP });
    const seat = "literal-workspace-program";
    let hasLaunch = false;
    try {
      const page = await context.newPage();
      const credential = await pairWorkspaceViewer(page, await fixture.controlInvitation());
      const request = gatewayFor(fixture.origin, credential);
      const conflicts = await exerciseLiteralConflict(page, { request, seat });
      hasLaunch = true;
      expect(conflicts).toEqual([]);
      const captured = await programHistory(request, seat);
      expect(captured).toContain("line two; $(printf unexpected) 'quoted'");
      expect(captured).toContain("literal environment");
      expect(captured).toContain(`<${LAUNCH_FOLDER}>`);
      const before = await pidOf(request, seat);
      await request("restart", { seat });
      await waitUntil(async () => (await pidOf(request, seat)) !== before, "a restarted persisted program");
      const restarted = await programHistory(request, seat);
      expect(restarted).toContain("line two; $(printf unexpected) 'quoted'");
      expect(restarted).toContain("literal environment");
      expect(await inspectPhoneDialog(page, { desktop: DESKTOP, phone: PHONE })).toBe(true);
      const after = await pidOf(request, seat);
      await page.getByRole("button", { name: "Check Seats", exact: true }).click();
      await page.getByRole("button", { name: `Open ${seat}`, exact: true }).click();
      expect(await pidOf(request, seat)).toBe(after);
      await page.locator("#seat-name").filter({ hasText: seat }).waitFor();
      expect(await page.locator("#workspace-dialog").isVisible()).toBe(false);
    } finally {
      await context.close();
      if (hasLaunch) {
        await fixture.command(["stop", seat]);
        await fixture.command(["undeclare", seat]);
      }
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "a new-program split retains application, paste and mouse modes independently of focus",
  async () => {
    const fixture = startedWorld();
    const context = await newBrowserContext({
      viewport: DESKTOP,
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const seat = "workspace-mode-probe";
    let hasLaunch = false;
    try {
      const page = await context.newPage();
      const receipts = await terminalReceipts(page);
      await pairWorkspaceViewer(page, await fixture.controlInvitation());
      await launchWorkspaceProbe(page, seat);
      hasLaunch = true;
      expect(await page.locator("[data-pane]").count()).toBe(2);
      expect(await exerciseWorkspaceModes(page, { seat, shell: fixture.invitations.seat, receipts })).toEqual(
        [],
      );
      await focusWorkspacePane(page, fixture.invitations.seat);
      expect(await visibleText(page)).not.toContain("APP_PASTE=");
      expect(await exercisePaneOrder(page, { seat, shell: fixture.invitations.seat })).toEqual([1, 2, 0]);
    } finally {
      await context.close();
      if (hasLaunch) {
        await fixture.command(["stop", seat]);
        await fixture.command(["undeclare", seat]);
      }
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "queued paste retains its originating pane across focus changes and is canceled when that pane is removed",
  async () => {
    const fixture = startedWorld();
    const seat = "workspace-raw-input";
    await fixture.command([
      "start",
      seat,
      "--provider",
      "/bin/bash",
      "--work-dir",
      "/tmp",
      "--",
      "--noprofile",
      "--norc",
      "-c",
      CAT_PROGRAM,
    ]);
    const context = await newBrowserContext({
      viewport: DESKTOP,
      permissions: ["clipboard-read", "clipboard-write"],
    });
    try {
      const page = await context.newPage();
      const receipts = await terminalReceipts(page);
      const credential = await pairWorkspaceViewer(page, await fixture.controlInvitation());
      const request = gatewayFor(fixture.origin, credential);
      await createInputWorkspace(page, { seat, shell: fixture.invitations.seat });
      const options = { seat, shell: fixture.invitations.seat, receipts };
      await focusDuringPaste(page, options);
      expect(await visibleText(page)).not.toContain("OWNED_END");
      const first = readCaptureResult(await request("capture", { seat, lines: 1000 }));
      if (!first.ok) {
        throw new Error("Cannot read the paste recipient.");
      }
      expect(first.value.text).toContain("OWNED_START");
      expect(first.value.text).toContain("OWNED_END");
      await removeDuringPaste(page, options);
      const remaining = readCaptureResult(await request("capture", { seat, lines: 1000 }));
      if (!remaining.ok) {
        throw new Error("Cannot read the removed pane's running program.");
      }
      expect(remaining.value.text).toContain("REMOVED_START");
      expect(remaining.value.text).not.toContain("REMOVED_END");
      expect(await visibleText(page)).not.toContain("REMOVED_END");
      expect((await pidOf(request, seat)) === undefined).toBe(false);
      expect(await page.locator("[data-pane]").count()).toBe(1);
    } finally {
      await context.close();
      await fixture.command(["stop", seat]);
      await fixture.command(["undeclare", seat]);
    }
  },
  JOURNEY_TIMEOUT_MS,
);
