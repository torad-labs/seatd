import { beforeAll, expect, test } from "@seatd/host/_seated-tests";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { objectOf } from "@seatd/protocol/result-field-readers";
import { readListResult } from "@seatd/protocol/verb-results-roster";
import type { Page } from "playwright";
import { chromium } from "playwright";
import { journeyContexts } from "./_browser-lifetime.adapter.ts";
import { startBrowserWorld } from "./_browser-world.adapter.ts";
import { callGateway, createInspectorWriter } from "./_inspector-world.adapter.ts";
import { waitForTerminal } from "./_terminal-journey.adapter.ts";

const FIXTURE_TIMEOUT_MS = 300_000;
const JOURNEY_TIMEOUT_MS = 90_000;
const HTTP_OK = 200;
const LIVE_ACTIVITY = /idle|working|waiting|running|unknown/u;
let world: Awaited<ReturnType<typeof startBrowserWorld>> | undefined;

type GatewayCall = (verb: string, args: JsonObject) => Promise<JsonValue>;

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
  "live session selection recovers an invalidated saved choice and refuses stale candidates without restarting",
  async () => {
    const fixture = world;
    const command = fixture?.command;
    if (fixture?.controlInvitation === undefined || command === undefined) {
      throw new Error("Session selection requires its own isolated browser fixture.");
    }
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
      const grant: unknown = await (await pairing).json();
      if (
        typeof grant !== "object" ||
        grant === null ||
        !("credential" in grant) ||
        typeof grant.credential !== "string"
      ) {
        throw new Error("The public pairing response contained no credential.");
      }
      const { credential } = grant;
      const request = (verb: string, args: JsonObject): Promise<JsonValue> =>
        callGateway({ origin: fixture.origin, credential, verb, args });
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
          await command(["stop", seat]);
          await command(["undeclare", seat]);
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
    if (world === undefined) {
      throw new Error("The inspector fixture did not start.");
    }
    for (const { invitation, notice } of [
      { invitation: world.invitations.control, notice: "Select a live candidate" },
      { invitation: world.invitations.watch, notice: "Watch access" },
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
        await page.getByRole("heading", { name: `Inspect ${world.invitations.seat}`, exact: true }).waitFor();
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
