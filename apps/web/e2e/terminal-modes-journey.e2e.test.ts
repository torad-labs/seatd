import { beforeAll, expect, test } from "@seatd/host/_seated-tests";
import { chromium } from "playwright";
import { journeyContexts } from "./_browser-lifetime.adapter.ts";
import { startBrowserWorld } from "./_browser-world.adapter.ts";
import { visibleText } from "./_terminal-journey.adapter.ts";
import {
  clickTerminal,
  clickUtf8Mouse,
  startModeProbe,
  terminalText,
  UTF8_MOUSE_REPORT,
} from "./_terminal-modes.adapter.ts";
import { observeTerminalSizes } from "./_terminal-size.adapter.ts";

const FIXTURE_TIMEOUT_MS = 300_000;
const CLEANUP_TIMEOUT_MS = 90_000;
const JOURNEY_TIMEOUT_MS = 90_000;
const HTTP_OK = 200;
const LEGACY_MOUSE_X = 900;
const APP_MOUSE_REPORT = /APP_MOUSE=1b5b3c30[0-9a-f]+4d1b5b3c30[0-9a-f]+6d/u;
const BINARY_MOUSE_REPORT =
  /APP_BINARY=1b5b4d20[89a-f][0-9a-f][0-9a-f]{2}1b5b4d23[89a-f][0-9a-f][0-9a-f]{2}/u;
const UTF8_BYTES = /APP_UTF8=(?<report>[0-9a-f]+)/u;
const CURSOR_REPLY = /QUERY_REPLY=1b5b(?:3[0-9])+3b(?:3[0-9])+52(?:\r?\n|$)/u;
let world: Awaited<ReturnType<typeof startBrowserWorld>> | undefined;

beforeAll(async () => {
  world = await startBrowserWorld();
}, FIXTURE_TIMEOUT_MS);

const newBrowserContext = journeyContexts(
  chromium,
  async () => {
    await world?.stop();
  },
  CLEANUP_TIMEOUT_MS,
);

test(
  "terminal applications receive mode-aware physical keys, touch arrows and mouse reports",
  async () => {
    if (world === undefined) {
      throw new Error("The isolated browser fixture did not start.");
    }
    const context = await newBrowserContext({ viewport: { width: 1600, height: 900 } });
    try {
      const page = await context.newPage();
      const receipts = observeTerminalSizes(page);
      const response = await page.goto(world.invitations.control);
      expect(response, "control navigation response").not.toBeNull();
      expect(response?.status()).toBe(HTTP_OK);
      await startModeProbe(page);
      expect(await visibleText(page)).toMatch(CURSOR_REPLY);
      const reloaded = await page.reload();
      expect(reloaded, "late attach navigation response").not.toBeNull();
      expect(reloaded?.status()).toBe(HTTP_OK);
      await terminalText(page, "REPLAY_EVICTED");
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await page.keyboard.press("ArrowUp");
      expect(await terminalText(page, "APP_KEY=")).toContain("APP_KEY=1b4f41");
      await page.getByRole("button", { name: "Down arrow", exact: true }).click();
      expect(await terminalText(page, "APP_TOUCH=")).toContain("APP_TOUCH=1b4f42");
      await clickTerminal(page);
      expect(await terminalText(page, "APP_MOUSE=")).toMatch(APP_MOUSE_REPORT);
      await terminalText(page, "BINARY_READY");
      await clickTerminal(page, LEGACY_MOUSE_X);
      expect(await terminalText(page, "APP_BINARY=")).toMatch(BINARY_MOUSE_REPORT);
      await clickUtf8Mouse(page, receipts);
      const utf8Report = UTF8_BYTES.exec(await terminalText(page, "APP_UTF8="))?.groups?.report;
      expect(utf8Report, "exact 1005 left-button press and release").toBe(UTF8_MOUSE_REPORT);
      await terminalText(page, "NORMAL_READY");
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await page.keyboard.press("ArrowUp");
      expect(await terminalText(page, "NORMAL_KEY=")).toContain("NORMAL_KEY=1b5b41");
      await page.getByRole("button", { name: "Down arrow", exact: true }).click();
      expect(await terminalText(page, "NORMAL_TOUCH=")).toContain("NORMAL_TOUCH=1b5b42");
      await clickTerminal(page);
      await page.keyboard.type("n");
      expect(await terminalText(page, "NORMAL_MOUSE=")).toContain("NORMAL_MOUSE=6e");
    } finally {
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);
