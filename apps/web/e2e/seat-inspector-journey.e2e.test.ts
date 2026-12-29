import { expect, test } from "@seatd/host/_seated-tests";
import { objectOf } from "@seatd/protocol/result-field-readers";
import { readListResult } from "@seatd/protocol/verb-results-roster";
import type { Page } from "playwright";
import { chromium } from "playwright";
import { browserJourney } from "./_browser-lifetime.adapter.ts";
import { credentialOf } from "./_browser-navigation.adapter.ts";
import { createInspectorWriter, type GatewayCall, gatewayFor } from "./_inspector-world.adapter.ts";
import { waitForTerminal } from "./_terminal-journey.adapter.ts";

const JOURNEY_TIMEOUT_MS = 90_000;
const HTTP_OK = 200;
const LIVE_ACTIVITY = /idle|working|waiting|running|unknown/u;
async function exerciseSessionChoice(
  page: Page,
  request: GatewayCall,
): Promise<{
  readonly boundText: string | null;
  readonly isBindingDisabledAfterStale: boolean;
  readonly isClearEnabledAfterInvalidation: boolean;
  readonly clearedText: string | null;
}> {
  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  await page.locator("#inspector-session").filter({ hasText: "ambiguous" }).waitFor();
  await page.locator("#inspector-candidates").selectOption("browser-chosen");
  await page.getByRole("button", { name: "Use selected session" }).click();
  await page.locator("#inspector-session").filter({ hasText: "bound" }).waitFor();
  const boundText = await page.locator("#inspector-session").textContent();
  await page.getByRole("button", { name: "Clear saved selection" }).click();
  await page.locator("#inspector-session").filter({ hasText: "ambiguous" }).waitFor();
  await page.locator("#inspector-candidates").selectOption("browser-first");
  const seat = (await page.locator("#inspector-title").textContent())?.slice("Inspect ".length);
  if (seat === undefined) {
    throw new Error("The inspected seat is unnamed.");
  }
  await request("write", { seat, bytes: "drop-first\n" });
  await waitForTerminal(page, "closed-first");
  await page.getByRole("button", { name: "Use selected session" }).click();
  await page.locator("#inspector-state").filter({ hasText: "Refresh before choosing again" }).waitFor();
  const isBindingDisabledAfterStale = await page
    .getByRole("button", { name: "Use selected session" })
    .isDisabled();
  await page.locator("#inspector-refresh").click();
  await page.locator("#inspector-session").filter({ hasText: "Observed session: browser-chosen" }).waitFor();
  await page.getByRole("button", { name: "Use selected session" }).click();
  await page.locator("#inspector-session").filter({ hasText: "bound" }).waitFor();
  await request("write", { seat, bytes: "drop-all\n" });
  await waitForTerminal(page, "removed-sessions");
  await page.locator("#inspector-refresh").click();
  await page.locator("#inspector-session").filter({ hasText: "the bound file changed" }).waitFor();
  const isClearEnabledAfterInvalidation = await page
    .getByRole("button", { name: "Clear saved selection" })
    .isEnabled();
  await page.getByRole("button", { name: "Clear saved selection" }).click();
  await page.locator("#inspector-session").filter({ hasText: "no writable session file" }).waitFor();
  const clearedText = await page.locator("#inspector-session").textContent();
  return { boundText, isBindingDisabledAfterStale, isClearEnabledAfterInvalidation, clearedText };
}

const { startedWorld, newBrowserContext } = browserJourney(chromium, JOURNEY_TIMEOUT_MS);

test(
  "live session selection recovers an invalidated saved choice and refuses stale candidates without restarting",
  async () => {
    const fixture = startedWorld();
    const seat = `inspect-${Date.now()}`;
    const writer = await createInspectorWriter(seat);
    const context = await newBrowserContext();
    let hasDeclaration = false;
    try {
      const page = await context.newPage();
      const pairing = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/pair");
      const navigation = await page.goto(await fixture.controlInvitation());
      if (navigation === null) {
        throw new Error("Session selection navigation returned no response.");
      }
      expect(navigation.status()).toBe(HTTP_OK);
      const request = gatewayFor(fixture.origin, credentialOf(await (await pairing).json()));
      await request("declare", writer.declaration);
      hasDeclaration = true;
      const started = objectOf(await request("start", { seat }));
      await page.getByRole("button", { name: seat, exact: true }).click();
      await waitForTerminal(page, "inspector-writer-ready");
      const observed = await exerciseSessionChoice(page, request);
      expect(observed.boundText).toContain("browser-chosen");
      expect(observed.isBindingDisabledAfterStale).toBe(true);
      expect(observed.isClearEnabledAfterInvalidation).toBe(true);
      expect(observed.clearedText).toContain("none ·");
      const current = readListResult(await request("list", {}));
      if (!(started.ok && current.ok) || typeof started.value.pid !== "number") {
        throw new Error("The public process result was malformed.");
      }
      expect(current.value.seats.find((row) => row.seat === seat)?.pid).toBe(started.value.pid);
    } finally {
      await context.close();
      try {
        if (hasDeclaration) {
          await fixture.command(["stop", seat]);
          await fixture.command(["undeclare", seat]);
        }
      } finally {
        await writer.remove();
      }
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "Control and Watch inspect real activity and leave a plain terminal unlinked",
  async () => {
    const { invitations } = startedWorld();
    for (const { invitation, notice } of [
      { invitation: invitations.control, notice: "Select a live candidate" },
      { invitation: invitations.watch, notice: "Watch access" },
    ]) {
      const context = await newBrowserContext();
      try {
        const page = await context.newPage();
        const response = await page.goto(invitation);
        if (response === null) {
          throw new Error("Inspector navigation returned no response.");
        }
        expect(response.status()).toBe(HTTP_OK);
        await page.locator("#activity").filter({ hasText: LIVE_ACTIVITY }).waitFor();
        await page.getByRole("button", { name: "Inspect", exact: true }).click();
        await page.getByRole("heading", { name: `Inspect ${invitations.seat}`, exact: true }).waitFor();
        await page.locator("#inspector-session").filter({ hasText: "Not identified" }).waitFor();
        expect(await page.locator("#inspector-activity").textContent()).toMatch(LIVE_ACTIVITY);
        expect(await page.locator("#inspector-candidates").isDisabled()).toBe(true);
        expect(await page.getByRole("button", { name: "Use selected session" }).isDisabled()).toBe(true);
        expect(await page.getByRole("button", { name: "Clear saved selection" }).isDisabled()).toBe(true);
        expect(await page.locator("#inspector-state").textContent()).toContain(notice);
        await page.locator("#inspector-refresh").click();
        await page.locator("#inspector-session").filter({ hasText: "Process coverage" }).waitFor();
        await page.locator("#inspector-close").click();
        expect(await page.locator("#inspector-dialog").isVisible()).toBe(false);
      } finally {
        await context.close();
      }
    }
  },
  JOURNEY_TIMEOUT_MS,
);
