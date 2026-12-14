import { beforeAll, expect, test } from "@seatd/host/_seated-tests";
import { chromium } from "playwright";
import { journeyContexts } from "./_browser-lifetime.adapter.ts";
import { startBrowserWorld } from "./_browser-world.adapter.ts";
import { ctrlLetter, focusAway, pasteFocusProbe, startFocusProbe } from "./_terminal-focus.adapter.ts";
import { waitForTerminal } from "./_terminal-journey.adapter.ts";
import { terminalText } from "./_terminal-modes.adapter.ts";

const FIXTURE_TIMEOUT_MS = 300_000;
const JOURNEY_TIMEOUT_MS = 90_000;
const HTTP_OK = 200;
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
  "touch Ctrl survives generated focus reports and applies to exactly the next user key",
  async () => {
    if (world === undefined) {
      throw new Error("The isolated browser fixture did not start.");
    }
    const context = await newBrowserContext({
      viewport: { width: 1200, height: 900 },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    try {
      const page = await context.newPage();
      const response = await page.goto(world.invitations.control);
      expect(response, "control navigation response").not.toBeNull();
      expect(response?.status()).toBe(HTTP_OK);
      await startFocusProbe(page);
      await focusAway(page, "FOCUS_OUT_1");
      expect(
        await ctrlLetter(page, { focus: "FOCUS_IN_1", label: "CTRL_FROM_BLUR=", letter: "c" }),
      ).toContain("CTRL_FROM_BLUR=03 IN=1 OUT=1");
      expect(await page.locator("#ctrl").getAttribute("aria-pressed")).toBe("false");
      await page.keyboard.type("d");
      expect(await terminalText(page, "PLAIN_AFTER_CTRL=")).toContain("PLAIN_AFTER_CTRL=64 IN=1 OUT=1");
      await page.getByRole("button", { name: "Ctrl", exact: true }).click();
      await waitForTerminal(page, "FOCUS_IN_2");
      await focusAway(page, "FOCUS_OUT_3");
      expect(await page.locator("#ctrl").getAttribute("aria-pressed")).toBe("true");
      await page.getByRole("button", { name: "Keyboard", exact: true }).click();
      await waitForTerminal(page, "FOCUS_IN_3");
      await page.keyboard.type("d");
      expect(await terminalText(page, "CTRL_AFTER_BLUR=")).toContain("CTRL_AFTER_BLUR=04 IN=3 OUT=3");
      await page.keyboard.type("c");
      expect(await terminalText(page, "PLAIN_FINAL=")).toContain("PLAIN_FINAL=63");
      await page.getByRole("button", { name: "Ctrl", exact: true }).click();
      await page.getByRole("button", { name: "Ctrl", exact: true }).click();
      expect(await page.locator("#ctrl").getAttribute("aria-pressed")).toBe("false");
      await page.keyboard.type("e");
      expect(await terminalText(page, "CANCELLED_CTRL=")).toContain("CANCELLED_CTRL=65 IN=5 OUT=5");
      const pasted = await pasteFocusProbe(page);
      expect(pasted[0]).toContain("LITERAL_FIRST=1b5b49");
      expect(pasted[1]).toContain("LITERAL_TWO=1b5b49");
      expect(pasted[2]).toContain("LITERAL_OUT=1b5b4f");
      expect(pasted[3]).toContain("FOCUS_AFTER_PASTE=71 IN=6 OUT=6");
    } finally {
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);
