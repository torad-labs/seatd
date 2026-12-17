import { beforeAll, expect, test } from "@seatd/host/_seated-tests";
import type { Page, Response } from "playwright";
import { chromium } from "playwright";
import { journeyContexts } from "./_browser-lifetime.adapter.ts";
import {
  delayAuthentication,
  observeConnections,
  overflowOutcome,
  remainsSignedOut,
} from "./_browser-reconnect.adapter.ts";
import { startBrowserWorld } from "./_browser-world.adapter.ts";
import { typeMarker, waitForTerminal } from "./_terminal-journey.adapter.ts";

const FIXTURE_TIMEOUT_MS = 300_000;
const JOURNEY_TIMEOUT_MS = 90_000;
const HTTP_OK = 200;
const OVERLAPPING_ATTEMPTS = 8;
/** The view's window is 1 MiB of characters and a chunk is 64 KiB: what an observer counts of its own limit. */
const CHUNKS_IN_WINDOW = 16;
const OVERFLOW_ROUNDS = 6;
const IN_FLIGHT_ROUNDS = 3;
const LIVE_ACTIVITY = /idle|working|waiting|running|unknown/u;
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

async function openViewer(page: Page, invitation: string): Promise<Response> {
  const response = await page.goto(invitation);
  if (response === null) {
    throw new Error("Browser navigation returned no response.");
  }
  await page.locator("#activity").filter({ hasText: LIVE_ACTIVITY }).waitFor();
  return response;
}

async function signedOut(page: Page): Promise<number> {
  const deleted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/session" && response.request().method() === "DELETE",
  );
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page.getByRole("heading", { name: "Take your seat." }).waitFor();
  return (await deleted).status();
}

async function overlapReconnects(
  page: Page,
  delayed: Awaited<ReturnType<typeof delayAuthentication>>,
): Promise<void> {
  for (let attempt = 0; attempt < OVERLAPPING_ATTEMPTS; attempt += 1) {
    await page.getByRole("button", { name: "Reconnect", exact: true }).click();
    await delayed.waitFor(attempt + 1);
  }
}

test(
  "eight overlapping delayed reconnects recover a usable terminal without orphan sockets",
  async () => {
    if (world === undefined) {
      throw new Error("The isolated browser fixture did not start.");
    }
    const context = await newBrowserContext();
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const connections = await observeConnections(page);
      expect((await openViewer(page, world.invitations.control)).status()).toBe(HTTP_OK);
      await connections.disconnect();
      const openedBefore = connections.opened();
      const delayed = await delayAuthentication(page);
      try {
        await overlapReconnects(page, delayed);
        expect(delayed.statuses()).toEqual(Array.from({ length: OVERLAPPING_ATTEMPTS }, () => HTTP_OK));
        await delayed.release();
        await connections.waitForActive(2);
        expect(connections.active()).toBe(2);
        await waitForTerminal(page, await typeMarker(page));
        expect(connections.opened() - openedBefore).toBe(2);
        expect(connections.active()).toBe(2);
        expect(await page.locator("#connection").textContent()).toBe("Control · connected");
        expect(await page.locator("#notice").isVisible()).toBe(false);
        expect(errors).toEqual([]);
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
  "signout cancels delayed session restoration and a catalog waiting for its handshake",
  async () => {
    if (world === undefined || world.invitations.controlPeer === undefined) {
      throw new Error("The isolated browser fixture needs a second control invitation.");
    }
    const restoredContext = await newBrowserContext();
    const handshakingContext = await newBrowserContext();
    try {
      const restored = await restoredContext.newPage();
      const first = await observeConnections(restored);
      expect((await openViewer(restored, world.invitations.controlPeer)).status()).toBe(HTTP_OK);
      await first.disconnect();
      const delayed = await delayAuthentication(restored);
      const openedBefore = first.opened();
      try {
        await overlapReconnects(restored, delayed);
        expect(delayed.statuses()).toEqual(Array.from({ length: OVERLAPPING_ATTEMPTS }, () => HTTP_OK));
        expect(await signedOut(restored)).toBe(HTTP_OK);
        await delayed.release();
        expect(await remainsSignedOut(restored, first.active)).toBe(true);
        expect(first.opened()).toBe(openedBefore);
        await restored.reload();
        await restored.getByRole("heading", { name: "Take your seat." }).waitFor();
        expect(await restored.locator("#workspace").isVisible()).toBe(false);
        expect(first.active()).toBe(0);
      } finally {
        await delayed.stop();
      }
      const handshaking = await handshakingContext.newPage();
      const second = await observeConnections(handshaking);
      expect((await openViewer(handshaking, world.invitations.watch)).status()).toBe(HTTP_OK);
      await second.disconnect();
      second.holdNextHandshake();
      await handshaking.getByRole("button", { name: "Reconnect", exact: true }).click();
      await second.waitForHandshake();
      const openedBeforeSignout = second.opened();
      expect(await signedOut(handshaking)).toBe(HTTP_OK);
      await second.waitForActive(0);
      second.releaseHandshake();
      expect(await remainsSignedOut(handshaking, second.active)).toBe(true);
      expect(second.opened()).toBe(openedBeforeSignout);
      expect(await handshaking.locator("#connection").textContent()).toBe("Signed out");
      expect(await handshaking.locator("#workspace").isVisible()).toBe(false);
    } finally {
      await Promise.all([handshakingContext.close(), restoredContext.close()]);
    }
  },
  JOURNEY_TIMEOUT_MS,
);

/** What each round should report: the whole window of chunks taken. */
function fullWindows(rounds: number): readonly number[] {
  return Array.from({ length: rounds }, () => CHUNKS_IN_WINDOW);
}

/** The overflow scenarios need a blank page of their own, not the seat. */
async function overflowOf(scenario: string): Promise<unknown> {
  const context = await newBrowserContext();
  try {
    return await overflowOutcome(await context.newPage(), scenario);
  } finally {
    await context.close();
  }
}

test(
  "a view that refused a chunk gets its whole window back once the accepted writes drain, round after round",
  async () => {
    expect(await overflowOf("overflowRounds")).toEqual({
      ok: true,
      result: {
        accepted: fullWindows(OVERFLOW_ROUNDS),
        afterDrain: Array.from({ length: OVERFLOW_ROUNDS }, () => true),
      },
    });
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "reconnects while accepted writes are still in flight leave the outstanding limit in force",
  async () => {
    // The streams of one page task share one window, however many reconnects there are.
    expect(await overflowOf("reconnectsInFlight")).toEqual({
      ok: true,
      result: {
        accepted: fullWindows(IN_FLIGHT_ROUNDS),
        afterDrain: Array.from({ length: IN_FLIGHT_ROUNDS }, () => true),
      },
    });
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "a healthy pane keeps painting what it is sent, before and after a reconnect",
  async () => {
    expect(await overflowOf("healthyPane")).toMatchObject({
      ok: true,
      result: { overflows: 0, shown: expect.stringContaining("after reconnect") },
    });
  },
  JOURNEY_TIMEOUT_MS,
);
