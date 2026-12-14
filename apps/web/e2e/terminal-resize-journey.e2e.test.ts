import { beforeAll, expect, test } from "@seatd/host/_seated-tests";
import { chromium } from "playwright";
import { journeyContexts } from "./_browser-lifetime.adapter.ts";
import { startBrowserWorld } from "./_browser-world.adapter.ts";
import { clickCropTarget } from "./_terminal-crop.adapter.ts";
import { waitForTerminal } from "./_terminal-journey.adapter.ts";
import { delayResizeAndPaint, readTargetPosition, startResizeProbe } from "./_terminal-resize.adapter.ts";
import { readRenderedGrid } from "./_terminal-size.adapter.ts";

const FIXTURE_TIMEOUT_MS = 300_000;
const JOURNEY_TIMEOUT_MS = 90_000;
const HTTP_OK = 200;
const MAX_NARROW_COLUMNS = 60;
const RESIZED_DIMENSIONS = /^\d{2} × /u;
let world: Awaited<ReturnType<typeof startBrowserWorld>> | undefined;

beforeAll(async () => {
  world = await startBrowserWorld();
}, FIXTURE_TIMEOUT_MS);
const newBrowserContext = journeyContexts(
  chromium,
  async () => {
    await world?.stop();
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "local reflow and a delayed older paint cannot send a wrong target, while typed keys and fresh clicks survive",
  async () => {
    if (world === undefined) {
      throw new Error("The isolated compiled browser fixture did not start.");
    }
    const context = await newBrowserContext({ viewport: { width: 1200, height: 800 } });
    const page = await context.newPage();
    const delayed = await delayResizeAndPaint(page);
    try {
      const response = await page.goto(world.invitations.control);
      expect(response, "control navigation response").not.toBeNull();
      expect(response?.status()).toBe(HTTP_OK);
      await startResizeProbe(page);
      const before = await readTargetPosition(page);
      delayed.arm();
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await page.keyboard.type("o");
      await delayed.waitForOldPaint();
      await page.setViewportSize({ width: 500, height: 800 });
      await delayed.waitForResize();
      expect((await readRenderedGrid(page)).cols).toBeLessThan(MAX_NARROW_COLUMNS);
      const reflowed = await readTargetPosition(page);
      expect(reflowed.rowOffset).toBeGreaterThan(before.rowOffset);
      await clickCropTarget(page);
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await page.keyboard.type("q");
      delayed.releasePaint();
      await waitForTerminal(page, "OLD_SNAPSHOT");
      // The older complete paint must not release the new grid's invalidation, even at a blank cell.
      await page.mouse.click(reflowed.x, reflowed.y);
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await page.keyboard.type("q");
      delayed.releaseResize();
      await page.locator("#dimensions").filter({ hasText: RESIZED_DIMENSIONS }).waitFor();
      await waitForTerminal(page, "KEYS=2 MOUSE=0 WRONG=0");
      await clickCropTarget(page);
      await waitForTerminal(page, "GOOD MOUSE=1 WRONG=0");
      expect(await page.locator("#terminal .xterm-rows").textContent()).toContain("GOOD MOUSE=1 WRONG=0");
      expect(await page.locator("#notice").isVisible()).toBe(false);
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await page.keyboard.type("e");
    } finally {
      delayed.releasePaint();
      delayed.releaseResize();
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);
