import { beforeAll, expect, test } from "@seatd/host/_seated-tests";
import type { Page } from "playwright";
import { chromium } from "playwright";
import { delayPairing, terminalReceipts } from "./_browser-lifecycle.adapter.ts";
import { journeyContexts } from "./_browser-lifetime.adapter.ts";
import { startBrowserWorld } from "./_browser-world.adapter.ts";
import { typeMarker, waitForTerminal } from "./_terminal-journey.adapter.ts";

const FIXTURE_TIMEOUT_MS = 300_000;
const JOURNEY_TIMEOUT_MS = 90_000;
const HTTP_OK = 200;
const RESIZED_VIEWPORT = { width: 900, height: 700 };
const LIVE_ACTIVITY = /idle|working|waiting|running|unknown/u;
let world: Awaited<ReturnType<typeof startBrowserWorld>> | undefined;
const createdSeats = new Set<string>();

beforeAll(async () => {
  world = await startBrowserWorld();
  createdSeats.add(world.invitations.seat);
}, FIXTURE_TIMEOUT_MS);
const newBrowserContext = journeyContexts(
  chromium,
  async () => {
    try {
      for (const seat of createdSeats) {
        if (seat !== world?.invitations.seat) {
          await removeSeat(seat);
        }
      }
    } finally {
      await world?.stop();
    }
  },
  JOURNEY_TIMEOUT_MS,
);

function fixture(): Required<Pick<NonNullable<typeof world>, "command" | "controlInvitation">> & {
  origin: string;
  seat: string;
} {
  if (world?.command === undefined || world.controlInvitation === undefined) {
    throw new Error("Lifecycle acceptance requires its own isolated browser fixture.");
  }
  return {
    command: world.command,
    controlInvitation: world.controlInvitation,
    origin: world.origin,
    seat: world.invitations.seat,
  };
}

async function startSeat(seat: string): Promise<void> {
  await fixture().command([
    "start",
    seat,
    "--work-dir",
    ".",
    "--provider",
    "/bin/bash",
    "--",
    "--noprofile",
    "--norc",
  ]);
  createdSeats.add(seat);
}

async function removeSeat(seat: string): Promise<void> {
  if (!createdSeats.has(seat)) {
    return;
  }
  await fixture().command(["stop", seat]);
  await fixture().command(["undeclare", seat]);
  createdSeats.delete(seat);
}

async function openViewer(page: Page): Promise<number> {
  const response = await page.goto(await fixture().controlInvitation());
  if (response === null) {
    throw new Error("Browser navigation returned no response.");
  }
  await page.locator("#activity").filter({ hasText: LIVE_ACTIVITY }).waitFor();
  return response.status();
}

test(
  "missing selection falls back to a survivor and later roster polling survives a real UNKNOWN_SEAT race",
  async () => {
    const context = await newBrowserContext();
    const missing = `missing-${Date.now()}`;
    const added = `added-${Date.now()}`;
    try {
      await startSeat(missing);
      const page = await context.newPage();
      const receipts = await terminalReceipts(page);
      expect(await openViewer(page)).toBe(HTTP_OK);
      await page.getByRole("button", { name: missing, exact: true }).click();
      await waitForTerminal(page, await typeMarker(page));
      await receipts.disconnect();
      await removeSeat(missing);
      await page.getByRole("button", { name: "Reconnect", exact: true }).click();
      await page.locator("#seat-name").filter({ hasText: fixture().seat }).waitFor();
      await waitForTerminal(page, await typeMarker(page));
      expect(await page.locator("#notice").isVisible()).toBe(false);
      await startSeat(added);
      await page.getByRole("button", { name: added, exact: true }).waitFor();
      const polls = receipts.count("list");
      const race = receipts.hold({ verb: "status", seat: fixture().seat, shouldPauseRequest: true });
      await race.waitForRequest();
      await removeSeat(fixture().seat);
      race.sendRequest();
      await race.waitForReply();
      expect(race.replies).toContainEqual(expect.objectContaining({ ok: false, error: "UNKNOWN_SEAT" }));
      race.release();
      await page.locator("#seat-name").filter({ hasText: added }).waitFor();
      await waitForTerminal(page, await typeMarker(page));
      expect(receipts.count("list")).toBeGreaterThan(polls);
      expect(await page.locator("#notice").isVisible()).toBe(false);
    } finally {
      await context.close();
      await removeSeat(added);
      if (!createdSeats.has(fixture().seat)) {
        await startSeat(fixture().seat);
      }
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test.each([
  { name: "manual", isInvitation: false },
  { name: "invitation startup", isInvitation: true },
])(
  "$name pairing survives a duplicate after the one-use invitation was consumed, including reload",
  async ({ isInvitation }) => {
    const context = await newBrowserContext();
    try {
      const page = await context.newPage();
      const invitation = await fixture().controlInvitation();
      const code = new URLSearchParams(new URL(invitation).hash.slice(1)).get("code");
      if (code === null) {
        throw new Error("The fixture did not issue an invitation code.");
      }
      const delayed = await delayPairing(page);
      try {
        let destination = fixture().origin;
        if (isInvitation) {
          destination = invitation;
        }
        const response = await page.goto(destination);
        expect(response, "pairing navigation response").not.toBeNull();
        expect(response?.status()).toBe(HTTP_OK);
        await page.locator("#pair-code").fill(code);
        if (!isInvitation) {
          await page.getByRole("button", { name: "Connect", exact: true }).click();
        }
        await delayed.waitForGrant();
        await page.getByRole("button", { name: "Connect", exact: true }).click();
        await delayed.release();
        await waitForTerminal(page, await typeMarker(page));
        expect(delayed.statuses()).toEqual([HTTP_OK]);
        expect(delayed.requests()).toBe(1);
        await page.reload();
        await waitForTerminal(page, await typeMarker(page));
        expect(await page.locator("#connection").textContent()).toBe("Control · connected");
        expect(await page.locator("#notice").isVisible()).toBe(false);
      } finally {
        await delayed.stop();
      }
    } finally {
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "an obsolete attach rejection stays quiet while a current real failure remains visible",
  async () => {
    const context = await newBrowserContext();
    const obsolete = `obsolete-${Date.now()}`;
    const failed = `failed-${Date.now()}`;
    try {
      await startSeat(obsolete);
      await startSeat(failed);
      const page = await context.newPage();
      const receipts = await terminalReceipts(page);
      expect(await openViewer(page)).toBe(HTTP_OK);
      const stale = receipts.hold({ verb: "watch", seat: obsolete });
      await page.getByRole("button", { name: obsolete, exact: true }).click();
      await stale.waitForReply();
      await page.getByRole("button", { name: fixture().seat, exact: true }).click();
      stale.release();
      await waitForTerminal(page, await typeMarker(page));
      expect(await page.locator("#notice").isVisible()).toBe(false);
      const current = receipts.hold({ verb: "watch", seat: failed, shouldPauseRequest: true });
      // The seat is about to leave the roster. A poll that read that would replace this pane and close the socket
      // its held request waits to use, so the roster waits until the failure is shown.
      receipts.holdRoster();
      await page.getByRole("button", { name: failed, exact: true }).click();
      await current.waitForRequest();
      await removeSeat(failed);
      current.sendRequest();
      await current.waitForReply();
      expect(current.replies).toContainEqual(expect.objectContaining({ ok: false, error: "UNKNOWN_SEAT" }));
      current.release();
      await page.locator("#notice").filter({ hasText: failed }).waitFor();
      expect(await page.locator("#notice").isVisible()).toBe(true);
    } finally {
      await context.close();
      await removeSeat(obsolete);
      await removeSeat(failed);
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test.each([{ verb: "resize" }, { verb: "watchResize" }])(
  "a delayed $verb reply stays quiet after switching seats",
  async ({ verb }) => {
    const context = await newBrowserContext();
    const replacement = `replacement-${Date.now()}`;
    try {
      await startSeat(replacement);
      const page = await context.newPage();
      const receipts = await terminalReceipts(page);
      expect(await openViewer(page)).toBe(HTTP_OK);
      await waitForTerminal(page, await typeMarker(page));
      const delayed = receipts.hold({ verb, seat: fixture().seat });
      await page.setViewportSize(RESIZED_VIEWPORT);
      await delayed.waitForReply();
      expect(delayed.replies).toContainEqual(expect.objectContaining({ ok: true }));
      await page.getByRole("button", { name: replacement, exact: true }).click();
      delayed.release();
      await waitForTerminal(page, await typeMarker(page));
      expect(await page.locator("#seat-name").textContent()).toBe(replacement);
      expect(await page.locator("#notice").isVisible()).toBe(false);
    } finally {
      await context.close();
      await removeSeat(replacement);
    }
  },
  JOURNEY_TIMEOUT_MS,
);
