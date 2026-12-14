import { beforeAll, expect, test } from "@seatd/host/_seated-tests";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { Page } from "playwright";
import { chromium } from "playwright";
import { journeyContexts } from "./_browser-lifetime.adapter.ts";
import { startBrowserWorld } from "./_browser-world.adapter.ts";
import { typeMarker, waitForTerminal } from "./_terminal-journey.adapter.ts";
import {
  observeTerminalSizes,
  readRenderedGrid,
  setCanonicalGrid,
  waitForViewportSize,
} from "./_terminal-size.adapter.ts";

const FIXTURE_TIMEOUT_MS = 300_000;
const JOURNEY_TIMEOUT_MS = 90_000;
const HTTP_OK = 200;
const CANONICAL_COLUMNS = 800;
const MAX_COLUMNS = 500;
const MAX_ROWS = 200;
const OVERSIZED_WINDOW = { width: 5000, height: 4000 };
const DIMENSIONS = /^(?<cols>\d+) × (?<rows>\d+)$/u;
const MAXIMUM_WIDTH = /^500 × /u;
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

function fixture(): NonNullable<typeof world> & { controlInvitation(): Promise<string> } {
  if (world?.controlInvitation === undefined) {
    throw new Error("Terminal sizing acceptance requires its isolated compiled fixture.");
  }
  return { ...world, controlInvitation: world.controlInvitation };
}

async function openViewer(page: Page, invitation: string): Promise<number> {
  const response = await page.goto(invitation);
  if (response === null) {
    throw new Error("Terminal viewer navigation returned no response.");
  }
  return response.status();
}

async function displayedGrid(page: Page): Promise<{ cols: number; rows: number }> {
  await page.locator("#dimensions").filter({ hasText: DIMENSIONS }).waitFor();
  const dimensions = DIMENSIONS.exec((await page.locator("#dimensions").textContent()) ?? "");
  return { cols: Number(dimensions?.groups?.cols), rows: Number(dimensions?.groups?.rows) };
}

test(
  "a phone Watch fits a legal 800-column seat without invalid crops or changing its canonical grid",
  async () => {
    const current = fixture();
    await setCanonicalGrid({
      origin: current.origin,
      invitation: await current.controlInvitation(),
      seat: current.invitations.seat,
      cols: CANONICAL_COLUMNS,
      rows: 24,
    });
    const context = await newBrowserContext({ viewport: { width: 390, height: 844 } });
    try {
      const phone = await context.newPage();
      const receipts = observeTerminalSizes(phone);
      expect(await openViewer(phone, current.invitations.watch)).toBe(HTTP_OK);
      await phone.locator("#dimensions").filter({ hasText: MAXIMUM_WIDTH }).waitFor();
      const size = await displayedGrid(phone);
      await waitForViewportSize(receipts, size);
      expect(await readRenderedGrid(phone)).toEqual(size);
      expect(size.cols).toBe(MAX_COLUMNS);
      expect(size.rows).toBeLessThanOrEqual(MAX_ROWS);
      expect(receipts.requests).toContainEqual({
        verb: "watchResize",
        args: { seat: current.invitations.seat, ...size, viewport: true },
      });
      expect(receipts.requests).not.toContainEqual(expect.objectContaining({ verb: "resize" }));
      expect(receipts.responses).toContainEqual({
        ok: true,
        result: { viewport: true, ...size },
      });
      expect(receipts.responses).toContainEqual(
        expect.objectContaining({
          result: expect.objectContaining({
            viewport: expect.objectContaining({ canonicalCols: CANONICAL_COLUMNS }),
          }),
        }),
      );
      const previousReplies = receipts.responses.length;
      await phone.setViewportSize({ width: 1100, height: 900 });
      await phone.reload();
      await phone.locator("#dimensions").filter({ hasText: MAXIMUM_WIDTH }).waitFor();
      const reloadedSize = await displayedGrid(phone);
      await waitForViewportSize(receipts, reloadedSize, previousReplies);
      expect(await readRenderedGrid(phone)).toEqual(reloadedSize);
      expect(receipts.responses.slice(previousReplies)).toContainEqual(
        expect.objectContaining({
          result: expect.objectContaining({
            viewport: expect.objectContaining({ canonicalCols: CANONICAL_COLUMNS }),
          }),
        }),
      );
      expect(receipts.requests).not.toContainEqual(expect.objectContaining({ verb: "resize" }));
      expect(receipts.responses).not.toContainEqual(expect.objectContaining({ ok: false }));
      expect(await phone.locator("#notice").isVisible()).toBe(false);
    } finally {
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "a viewer's first resize on attach is the grid it draws",
  async () => {
    const current = fixture();
    const context = await newBrowserContext({ viewport: { width: 1600, height: 1000 } });
    try {
      const page = await context.newPage();
      const receipts = observeTerminalSizes(page);
      // Attach must fit the visible controls even if Chromium has not delivered the terminal resize notification.
      await page.addInitScript(() => {
        const { observe } = ResizeObserver.prototype;
        ResizeObserver.prototype.observe = function (
          this: ResizeObserver,
          target: Element,
          options?: ResizeObserverOptions,
        ): void {
          if (target.id !== "terminal-scroll") {
            observe.call(this, target, options);
          }
        };
      });
      expect(await openViewer(page, await current.controlInvitation())).toBe(HTTP_OK);
      await page.locator("#keyboard:enabled").waitFor();
      await page.getByRole("region", { name: "Terminal keys" }).waitFor();
      const rendered = await readRenderedGrid(page);
      const first = receipts.requests.find(
        (request) => isJsonObjectValue(request) && request.verb === "resize",
      );
      expect(first).toEqual({
        verb: "resize",
        args: { seat: current.invitations.seat, ...rendered },
      });
    } finally {
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "an oversized Control attaches at 500 by 200, types live, and resizes within the viewport tier",
  async () => {
    const current = fixture();
    const invitation = await current.controlInvitation();
    const context = await newBrowserContext({ viewport: OVERSIZED_WINDOW });
    try {
      const page = await context.newPage();
      const receipts = observeTerminalSizes(page);
      expect(await openViewer(page, invitation)).toBe(HTTP_OK);
      await page.locator("#dimensions").filter({ hasText: "500 × 200" }).waitFor();
      expect(await readRenderedGrid(page)).toEqual({ cols: MAX_COLUMNS, rows: MAX_ROWS });
      await waitForTerminal(page, await typeMarker(page));
      expect(receipts.requests).toContainEqual({
        verb: "watch",
        args: {
          seat: current.invitations.seat,
          viewport: { cols: MAX_COLUMNS, rows: MAX_ROWS },
          inputModes: true,
        },
      });
      await page.setViewportSize({ width: 900, height: 700 });
      await page.locator("#dimensions").filter({ hasNotText: "500 × 200" }).waitFor();
      const small = await displayedGrid(page);
      expect(small.cols).toBeLessThan(MAX_COLUMNS);
      expect(small.rows).toBeLessThan(MAX_ROWS);
      expect(await readRenderedGrid(page)).toEqual(small);
      await waitForTerminal(page, await typeMarker(page));
      await page.setViewportSize(OVERSIZED_WINDOW);
      await page.locator("#dimensions").filter({ hasText: "500 × 200" }).waitFor();
      expect(await readRenderedGrid(page)).toEqual({ cols: MAX_COLUMNS, rows: MAX_ROWS });
      await waitForTerminal(page, await typeMarker(page));
      expect(receipts.responses).not.toContainEqual(expect.objectContaining({ ok: false }));
      expect(await page.locator("#notice").isVisible()).toBe(false);
    } finally {
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);
