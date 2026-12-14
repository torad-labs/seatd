import { beforeAll, expect, test } from "@seatd/host/_seated-tests";
import { readCaptureResult } from "@seatd/protocol/verb-capture";
import { readWorkspaceResult } from "@seatd/protocol/verb-workspace";
import { chromium } from "playwright";
import { terminalReceipts } from "./_browser-lifecycle.adapter.ts";
import { journeyContexts } from "./_browser-lifetime.adapter.ts";
import {
  initialTargetUrl,
  navigationRequests,
  pairWithoutTerminal,
  terminalRequests,
} from "./_browser-navigation.adapter.ts";
import { startBrowserWorld } from "./_browser-world.adapter.ts";
import { callGateway } from "./_inspector-world.adapter.ts";
import { typeMarker, waitForTerminal } from "./_terminal-journey.adapter.ts";
import { pairWorkspaceViewer, waitUntil, workspacePane } from "./_workspace-journey.adapter.ts";

const FIXTURE_TIMEOUT_MS = 300_000;
const JOURNEY_TIMEOUT_MS = 90_000;
const DESKTOP = { width: 1440, height: 1000 };
const TARGET = "z-initial-navigation-fixture";
const VIEWPORT_VERBS = ["watch", "watchResize", "resize"];
let world: Awaited<ReturnType<typeof startBrowserWorld>> | undefined;

beforeAll(async () => {
  world = await startBrowserWorld();
  if (world.command === undefined) {
    throw new Error("Initial navigation tests require an isolated owned fixture.");
  }
  await world.command([
    "start",
    TARGET,
    "--provider",
    "/bin/bash",
    "--work-dir",
    "/tmp",
    "--",
    "--noprofile",
    "--norc",
  ]);
}, FIXTURE_TIMEOUT_MS);
const newBrowserContext = journeyContexts(
  chromium,
  async () => {
    try {
      await world?.command?.(["stop", TARGET]);
      await world?.command?.(["undeclare", TARGET]);
    } finally {
      await world?.stop();
    }
  },
  JOURNEY_TIMEOUT_MS,
);

function fixtureOf(): NonNullable<typeof world> & { controlInvitation(): Promise<string> } {
  if (world?.controlInvitation === undefined) {
    throw new Error("Initial navigation needs the isolated invitation endpoint.");
  }
  return { ...world, controlInvitation: world.controlInvitation };
}

test(
  "fresh Control bootstrap attaches and resizes only the explicit seat before any user selection",
  async () => {
    const fixture = fixtureOf();
    const context = await newBrowserContext({ viewport: DESKTOP });
    try {
      const page = await context.newPage();
      const requests = navigationRequests(page);
      const url = initialTargetUrl(await fixture.controlInvitation(), `?seat=${encodeURIComponent(TARGET)}`);
      const credential = await pairWorkspaceViewer(page, url);
      expect(await page.locator("#seat-name").textContent()).toBe(TARGET);
      expect(await page.getByRole("button", { name: fixture.invitations.seat, exact: true }).count()).toBe(1);
      const marker = await typeMarker(page);
      await waitForTerminal(page, marker);
      await page.reload();
      await page.getByRole("button", { name: "Keyboard", exact: true }).waitFor({ state: "visible" });
      await waitUntil(
        async () => requests.filter((request) => request.verb === "watch").length >= 2,
        "target reattach after reload",
      );
      const viewers = terminalRequests(requests);
      expect(viewers.some((request) => request.verb === "resize")).toBe(true);
      expect(viewers.some((request) => request.verb === "watch")).toBe(true);
      expect([...new Set(viewers.map((request) => request.seat))]).toEqual([TARGET]);
      const other = readCaptureResult(
        await callGateway({
          origin: fixture.origin,
          credential,
          verb: "capture",
          args: { seat: fixture.invitations.seat, lines: 100 },
        }),
      );
      if (!other.ok) {
        throw new Error("The first listed fixture's public history is unavailable.");
      }
      expect(other.value.text).not.toContain(marker);
    } finally {
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "explicit workspace bootstrap opens only its panes and an explicit seat overrides the saved workspace choice",
  async () => {
    const fixture = fixtureOf();
    const credential = await pairWithoutTerminal(await fixture.controlInvitation());
    const created = readWorkspaceResult(
      await callGateway({
        origin: fixture.origin,
        credential,
        verb: "workspaceCreate",
        args: { name: "Initial destination", seat: TARGET },
      }),
    );
    if (!created.ok) {
      throw new Error("Cannot create layout metadata through the public gateway.");
    }
    const { workspace } = created.value;
    const context = await newBrowserContext({ viewport: DESKTOP });
    try {
      const page = await context.newPage();
      const requests = navigationRequests(page);
      await pairWorkspaceViewer(
        page,
        initialTargetUrl(await fixture.controlInvitation(), `?workspace=${encodeURIComponent(workspace.id)}`),
      );
      await workspacePane(page, TARGET).waitFor();
      await waitUntil(
        async () => requests.some((request) => request.verb === "watch"),
        "initial workspace stream",
      );
      expect(terminalRequests(requests).some((request) => request.verb === "resize")).toBe(false);
      expect([...new Set(terminalRequests(requests).map((request) => request.seat))]).toEqual([TARGET]);
      // Make the preference through the public chooser, then navigate before the next bootstrap.
      await page.locator("#workspace-select").selectOption("");
      await page.locator("#workspace-select").selectOption(workspace.id);
      await workspacePane(page, TARGET).waitFor();
      const before = requests.length;
      await page.goto(initialTargetUrl(fixture.origin, `?seat=${encodeURIComponent(TARGET)}`));
      await waitUntil(
        async () => requests.slice(before).some((request) => request.verb === "resize"),
        "explicit single seat despite workspace preference",
      );
      expect(await page.locator("#pane-canvas").isVisible()).toBe(false);
      expect([...new Set(terminalRequests(requests.slice(before)).map((request) => request.seat))]).toEqual([
        TARGET,
      ]);
    } finally {
      await context.close();
      await callGateway({
        origin: fixture.origin,
        credential,
        verb: "workspaceDelete",
        args: { workspaceId: workspace.id, expectedRevision: workspace.revision },
      });
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "missing explicit seat stays refused across polling and reconnect until a user chooses a seat",
  async () => {
    const fixture = fixtureOf();
    const context = await newBrowserContext({ viewport: DESKTOP });
    try {
      const page = await context.newPage();
      const receipts = await terminalReceipts(page);
      const requests = navigationRequests(page);
      await page.goto(initialTargetUrl(await fixture.controlInvitation(), "?seat=missing-owned-target"));
      await page
        .locator("#notice")
        .filter({ hasText: "Requested seat missing-owned-target is unavailable" })
        .waitFor();
      await waitUntil(async () => receipts.count("list") >= 2, "a second real roster poll");
      expect(terminalRequests(requests)).toEqual([]);
      await receipts.disconnect();
      await page.locator("#connection").filter({ hasText: "Disconnected" }).waitFor();
      await page.getByRole("button", { name: "Reconnect", exact: true }).click();
      await page
        .locator("#notice")
        .filter({ hasText: "Requested seat missing-owned-target is unavailable" })
        .waitFor();
      expect(receipts.count("resize") + receipts.count("watch") + receipts.count("watchResize")).toBe(0);
      await page.reload();
      await page
        .locator("#notice")
        .filter({ hasText: "Requested seat missing-owned-target is unavailable" })
        .waitFor();
      expect(terminalRequests(requests)).toEqual([]);
      expect(await page.getByRole("button", { name: "Keyboard", exact: true }).isVisible()).toBe(false);
      await page.getByRole("button", { name: TARGET, exact: true }).click();
      await waitUntil(async () => receipts.count("watch") > 0, "manual recovery stream");
      expect([...new Set(terminalRequests(requests).map((request) => request.seat))]).toEqual([TARGET]);
    } finally {
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);

test(
  "missing or invalid workspace targets never fall back to another program",
  async () => {
    const fixture = fixtureOf();
    const context = await newBrowserContext({ viewport: DESKTOP });
    try {
      const page = await context.newPage();
      const requests = navigationRequests(page);
      await page.goto(
        initialTargetUrl(
          await fixture.controlInvitation(),
          new URLSearchParams({ workspace: "missing" }).toString(),
        ),
      );
      await page.locator("#notice").filter({ hasText: "requested workspace is unavailable" }).waitFor();
      await waitUntil(
        async () => requests.filter((request) => request.verb === "list").length >= 2,
        "missing workspace polling",
      );
      expect(terminalRequests(requests)).toEqual([]);
      expect(await page.locator("[data-pane]").count()).toBe(0);
      await page.goto(
        initialTargetUrl(fixture.origin, new URLSearchParams({ seat: "one", workspace: "two" }).toString()),
      );
      await page.locator("#notice").filter({ hasText: "Choose one initial target" }).waitFor();
      expect(requests.filter((request) => VIEWPORT_VERBS.includes(request.verb))).toEqual([]);
    } finally {
      await context.close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);
