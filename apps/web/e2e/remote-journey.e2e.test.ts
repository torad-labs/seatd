import { beforeAll, expect, test } from "@seatd/host/_seated-tests";
import type {
  Response as BrowserResponse,
  WebSocket as BrowserSocket,
  Page,
  WebSocketRoute,
} from "playwright";
import { chromium } from "playwright";
import { journeyContexts } from "./_browser-lifetime.adapter.ts";
import { startBrowserWorld } from "./_browser-world.adapter.ts";
import {
  endSeat,
  pasteCommands,
  typeMarker,
  visibleText,
  waitForTerminal,
} from "./_terminal-journey.adapter.ts";

const invitationFile: string | undefined = Bun.env.SEATD_WEB_TEST_INVITATIONS;
let preparedInvitations: Invitations | undefined;
let stopWorld: (() => Promise<void>) | undefined;
const FIXTURE_TIMEOUT_MS = 300_000;
const CLEANUP_TIMEOUT_MS = 90_000;
const POLL_ATTEMPTS = 30;
const POLL_DELAY_MS = 250;
const JOURNEY_TIMEOUT_MS = 90_000;
const PHONE_WIDTH = 390;
const PHONE_HEIGHT = 844;
const DESKTOP_WIDTH = 1440;
const DESKTOP_HEIGHT = 900;
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const LIVE_ACTIVITY = /idle|working|waiting|running|unknown/u;
const CONNECTED_WATCH = /^Watch · connected$/u;

interface Invitations {
  readonly control: string;
  readonly watch: string;
  readonly seat: string;
}

async function readInvitations(): Promise<Invitations> {
  if (preparedInvitations !== undefined) {
    return preparedInvitations;
  }
  if (invitationFile === undefined) {
    throw new Error("SEATD_WEB_TEST_INVITATIONS is required");
  }
  const invitations: unknown = await Bun.file(invitationFile).json();
  if (
    typeof invitations !== "object" ||
    invitations === null ||
    !("control" in invitations) ||
    !("watch" in invitations) ||
    !("seat" in invitations) ||
    typeof invitations.control !== "string" ||
    typeof invitations.watch !== "string" ||
    typeof invitations.seat !== "string"
  ) {
    throw new Error("Invalid acceptance invitations");
  }
  return { control: invitations.control, watch: invitations.watch, seat: invitations.seat };
}

async function waitForHistory(page: Page, marker: string): Promise<string> {
  let text = "";
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    text = await visibleText(page);
    if (text.includes(marker)) {
      break;
    }
    await Bun.sleep(POLL_DELAY_MS);
  }
  return text;
}

async function openViewers(): Promise<{
  control: Page;
  watch: Page;
  errors: string[];
  controlSockets: BrowserSocket[];
  close(): Promise<void>;
}> {
  const phone = await newBrowserContext({
    viewport: { width: PHONE_WIDTH, height: PHONE_HEIGHT },
    isMobile: true,
    hasTouch: true,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  let desktop: Awaited<ReturnType<typeof newBrowserContext>> | undefined;
  try {
    const desktopContext = await newBrowserContext({
      viewport: { width: DESKTOP_WIDTH, height: DESKTOP_HEIGHT },
    });
    desktop = desktopContext;
    const control = await phone.newPage();
    const watch = await desktopContext.newPage();
    const errors: string[] = [];
    const controlSockets: BrowserSocket[] = [];
    control.on("websocket", (socket) => controlSockets.push(socket));
    control.on("pageerror", (error) => errors.push(error.message));
    watch.on("pageerror", (error) => errors.push(error.message));
    return {
      control,
      watch,
      errors,
      controlSockets,
      close: (): Promise<void> => Promise.all([desktopContext.close(), phone.close()]).then(() => undefined),
    };
  } catch (error) {
    try {
      await desktop?.close();
    } finally {
      await phone.close();
    }
    throw error;
  }
}

interface Navigation {
  readonly control: BrowserResponse | null;
  readonly watch: BrowserResponse | null;
  readonly watchCredential: string;
}

async function navigateViewers(options: {
  control: Page;
  watch: Page;
  invitations: Invitations;
}): Promise<Navigation> {
  const pairing = options.watch.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/pair",
  );
  const control = await options.control.goto(options.invitations.control);
  const watch = await options.watch.goto(options.invitations.watch);
  const grant: unknown = await (await pairing).json();
  if (
    typeof grant !== "object" ||
    grant === null ||
    !("credential" in grant) ||
    typeof grant.credential !== "string"
  ) {
    throw new Error("No browser session was issued");
  }
  await options.control.locator("#seat-select").selectOption(options.invitations.seat);
  await options.watch.getByRole("button", { name: options.invitations.seat, exact: true }).click();
  await options.control.locator("#activity").filter({ hasText: LIVE_ACTIVITY }).waitFor();
  await options.watch.locator("#activity").filter({ hasText: LIVE_ACTIVITY }).waitFor();
  return { control, watch, watchCredential: grant.credential };
}

async function reconnectWatch(options: {
  watch: Page;
  routes: WebSocketRoute[];
  seat: string;
}): Promise<void> {
  for (const route of options.routes.splice(0)) {
    await route.close();
  }
  await options.watch.locator("#connection").filter({ hasText: "Disconnected" }).waitFor();
  await options.watch.getByRole("button", { name: "Reconnect", exact: true }).click();
  await options.watch.locator("#connection").filter({ hasText: CONNECTED_WATCH }).waitFor();
  await options.watch.getByRole("button", { name: options.seat, exact: true }).click();
}

async function revokeWatch(options: {
  watch: Page;
  credential: string;
}): Promise<{ deleted: number; rejected: number }> {
  const deletion = options.watch.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/session" && response.request().method() === "DELETE",
  );
  await options.watch.getByRole("button", { name: "Sign out", exact: true }).click();
  const deleted = (await deletion).status();
  await options.watch.getByRole("heading", { name: "Take your seat." }).waitFor();
  const rejected = await options.watch.request.get(new URL("/api/session", options.watch.url()).href, {
    headers: { authorization: `Bearer ${options.credential}` },
  });
  return { deleted, rejected: rejected.status() };
}

beforeAll(async () => {
  if (invitationFile === undefined) {
    const world = await startBrowserWorld();
    preparedInvitations = world.invitations;
    stopWorld = (): Promise<void> => world.stop();
  }
}, FIXTURE_TIMEOUT_MS);

const newBrowserContext = journeyContexts(
  chromium,
  async () => {
    await stopWorld?.();
  },
  CLEANUP_TIMEOUT_MS,
);

test(
  "phone control, live watch, history, transport recovery and revocation",
  async () => {
    const invitations = await readInvitations();
    const { close, control, watch, errors, controlSockets } = await openViewers();
    try {
      const routes: WebSocketRoute[] = [];
      await watch.routeWebSocket("**/api/terminal", (route) => {
        routes.push(route.connectToServer());
      });
      const navigation = await navigateViewers({ control, watch, invitations });
      expect(navigation.control, "phone navigation response").not.toBeNull();
      expect(navigation.watch, "watch navigation response").not.toBeNull();
      expect(navigation.control?.status()).toBe(HTTP_OK);
      expect(navigation.watch?.status()).toBe(HTTP_OK);
      expect(new URL(control.url()).hash).toBe("");
      expect(new URL(watch.url()).hash).toBe("");
      expect(await watch.getByRole("button", { name: "Keyboard", exact: true }).isVisible()).toBe(false);
      expect(await watch.locator("#touch-keys").isVisible()).toBe(false);
      const ctrl = control.getByRole("button", { name: "Ctrl", exact: true });
      await ctrl.click();
      expect(await ctrl.getAttribute("aria-pressed")).toBe("true");
      await control.getByRole("button", { name: "C-c", exact: true }).click();
      expect(await ctrl.getAttribute("aria-pressed")).toBe("false");
      const marker = await typeMarker(control);
      await waitForTerminal(control, marker);
      await waitForTerminal(watch, marker);
      expect(await waitForHistory(watch, marker)).toContain(marker);
      const pasted = await pasteCommands(control);
      expect(pasted.before).not.toContain(pasted.marker);
      await waitForTerminal(watch, pasted.marker);
      await reconnectWatch({ watch, routes, seat: invitations.seat });
      const afterReconnect = await typeMarker(control);
      await waitForTerminal(watch, afterReconnect);
      expect(await visibleText(watch)).toContain(afterReconnect);
      expect(await control.locator("#mode").textContent()).toBe("Control");
      expect(await watch.locator("#mode").textContent()).toBe("Watch only");
      const workspace = await control.locator("#workspace").boundingBox();
      expect(workspace?.width).toBeLessThanOrEqual(PHONE_WIDTH);
      if (Bun.env.SEATD_WEB_TEST_SCREENSHOT !== undefined) {
        await control.screenshot({ path: Bun.env.SEATD_WEB_TEST_SCREENSHOT, fullPage: true });
      }
      const revocation = await revokeWatch({ watch, credential: navigation.watchCredential });
      expect(revocation.deleted).toBe(HTTP_OK);
      expect(revocation.rejected).toBe(HTTP_UNAUTHORIZED);
      expect(await watch.locator("#workspace").isVisible()).toBe(false);
      expect(await visibleText(control)).toContain(afterReconnect);
      expect(errors).toEqual([]);
      await endSeat(control, controlSockets);
      expect(await control.getByRole("button", { name: "Keyboard", exact: true }).isDisabled()).toBe(true);
    } finally {
      await close();
    }
  },
  JOURNEY_TIMEOUT_MS,
);
