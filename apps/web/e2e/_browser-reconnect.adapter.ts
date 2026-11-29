import type { APIResponse, Page, Route, WebSocket, WebSocketRoute } from "playwright";

const WAIT_MS = 10_000;
const POLL_MS = 20;
const SESSION_URL = "**/api/session";
const SIGNOUT_OBSERVATION_MS = 500;
const DISCONNECTED = /^Disconnected$/u;

interface HeldResponse {
  readonly route: Route;
  readonly response: APIResponse;
}

async function until(read: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!read() && Date.now() < deadline) {
    await Bun.sleep(POLL_MS);
  }
  if (!read()) {
    throw new Error(`Browser transport did not reach ${description}.`);
  }
}

async function deliver(held: HeldResponse): Promise<void> {
  try {
    await held.route.fulfill({ response: held.response });
  } catch (error) {
    if (held.route.request().failure() === null) {
      throw error;
    }
  } finally {
    await held.response.dispose();
  }
}

/** Observe the settled signed-out view over the interval in which a released local reply can act. */
export async function remainsSignedOut(page: Page, active: () => number): Promise<boolean> {
  const deadline = Date.now() + SIGNOUT_OBSERVATION_MS;
  do {
    if (
      active() !== 0 ||
      (await page.locator("#workspace").isVisible()) ||
      (await page.locator("#connection").textContent()) !== "Signed out"
    ) {
      return false;
    }
    await Bun.sleep(POLL_MS);
  } while (Date.now() < deadline);
  return true;
}

/** Delay genuine successful HTTP responses; authentication and revocation still reach the server. */
export async function delayAuthentication(page: Page): Promise<{
  statuses(): number[];
  waitFor(count: number): Promise<void>;
  release(): Promise<void>;
  stop(): Promise<void>;
}> {
  const held: HeldResponse[] = [];
  const statuses: number[] = [];
  let isHolding = true;
  const interceptSession = async (route: Route): Promise<void> => {
    if (route.request().method() !== "GET" || !isHolding) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    statuses.push(response.status());
    if (isHolding) {
      held.push({ route, response });
    } else {
      await deliver({ route, response });
    }
  };
  await page.route(SESSION_URL, interceptSession);
  return {
    statuses: () => [...statuses],
    waitFor: (count: number) => until(() => held.length >= count, `${count} delayed session responses`),
    async release(): Promise<void> {
      isHolding = false;
      await Promise.all(held.splice(0).map(deliver));
    },
    async stop(): Promise<void> {
      isHolding = false;
      await Promise.all(held.splice(0).map(deliver));
      await page.unroute(SESSION_URL, interceptSession);
    },
  };
}

/** Observe browser sockets and pause real server messages before the public authentication reply. */
export async function observeConnections(page: Page): Promise<{
  active(): number;
  opened(): number;
  disconnect(): Promise<void>;
  waitForActive(count: number): Promise<void>;
  holdNextHandshake(): void;
  waitForHandshake(): Promise<void>;
  releaseHandshake(): void;
}> {
  const sockets: WebSocket[] = [];
  const servers: WebSocketRoute[] = [];
  let shouldHold = false;
  const heldMessages: {
    readonly route: WebSocketRoute;
    readonly message: Parameters<WebSocketRoute["send"]>[0];
  }[] = [];
  page.on("websocket", (socket) => sockets.push(socket));
  await page.routeWebSocket("**/api/terminal", (route) => {
    const server = route.connectToServer();
    servers.push(server);
    if (shouldHold) {
      shouldHold = false;
      server.onMessage((message) => {
        heldMessages.push({ route, message });
      });
    }
  });
  const active = (): number => sockets.filter((socket) => !socket.isClosed()).length;
  return {
    active,
    opened: () => sockets.length,
    async disconnect(): Promise<void> {
      await Promise.all(servers.splice(0).map((server) => server.close()));
      await until(() => active() === 0, "all prior sockets closed");
      await page.locator("#connection").filter({ hasText: DISCONNECTED }).waitFor();
    },
    waitForActive: (count: number) => until(() => active() === count, `${count} open browser sockets`),
    holdNextHandshake(): void {
      heldMessages.length = 0;
      shouldHold = true;
    },
    waitForHandshake: () => until(() => heldMessages.length > 0, "a delayed server handshake"),
    releaseHandshake(): void {
      for (const held of heldMessages.splice(0)) {
        held.route.send(held.message);
      }
    },
  };
}
