import { beforeAll, expect, test } from "@seatd/host/_seated-tests";
import { chromium } from "playwright";
import { journeyContexts } from "./_browser-lifetime.adapter.ts";
import { startBrowserWorld } from "./_browser-world.adapter.ts";
import { clickCropTarget, startCropProbe } from "./_terminal-crop.adapter.ts";
import { waitForTerminal } from "./_terminal-journey.adapter.ts";

const FIXTURE_TIMEOUT_MS = 300_000;
const JOURNEY_TIMEOUT_MS = 90_000;
const HTTP_OK = 200;
const MIN_CANONICAL_COLS = 120;
const GRID = /GRID_PROOF=(?<cols>\d+),(?<rows>\d+)/u;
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
  "small and large control viewers click the same canonical item in SGR and legacy mouse modes",
  async () => {
    if (world?.invitations.controlPeer === undefined) {
      throw new Error("The fixture needs a second one-use control invitation.");
    }
    const smallContext = await newBrowserContext({ viewport: { width: 800, height: 650 } });
    const largeContext = await newBrowserContext({ viewport: { width: 1600, height: 1000 } });
    try {
      const small = await smallContext.newPage();
      const response = await small.goto(world.invitations.control);
      expect(response, "small control navigation").not.toBeNull();
      expect(response?.status()).toBe(HTTP_OK);
      await startCropProbe(small);
      const large = await largeContext.newPage();
      const peerResponse = await large.goto(world.invitations.controlPeer);
      expect(peerResponse, "large control navigation").not.toBeNull();
      expect(peerResponse?.status()).toBe(HTTP_OK);
      await waitForTerminal(large, "CROP_READY");
      await large.getByRole("button", { name: "Keyboard", exact: true }).click();
      await large.keyboard.type("p");
      await waitForTerminal(small, "GRID_PROOF=");
      const text = await small.locator("#terminal .xterm-rows").textContent();
      const grid = GRID.exec(text ?? "");
      expect(grid, "application reports its actual PTY dimensions").not.toBeNull();
      expect(Number(grid?.groups?.cols)).toBeGreaterThan(MIN_CANONICAL_COLS);
      expect(Number(grid?.groups?.rows)).toBeGreaterThan(
        await small.locator("#terminal .xterm-rows > div").count(),
      );
      await clickCropTarget(small);
      await waitForTerminal(small, "SGR_SMALL_OK");
      expect(await small.locator("#terminal .xterm-rows").textContent()).toContain("SGR_SMALL_OK");
      await clickCropTarget(large, "SGR_SMALL_OK");
      await waitForTerminal(large, "SGR_LARGE_OK");
      expect(await large.locator("#terminal .xterm-rows").textContent()).toContain("SGR_LARGE_OK");
      await clickCropTarget(small, "LEGACY_READY");
      await waitForTerminal(small, "CROP_DONE");
      // A wrong click paints WRONG=… in its place, and this wait then fails with the screen's text.
      await waitForTerminal(small, "LEGACY_SMALL_OK");
      await small.getByRole("button", { name: "Keyboard", exact: true }).click();
      await small.keyboard.type("q");
    } finally {
      await Promise.all([largeContext.close(), smallContext.close()]);
    }
  },
  JOURNEY_TIMEOUT_MS,
);
