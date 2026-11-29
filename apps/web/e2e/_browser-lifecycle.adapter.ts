import type { APIResponse, Page, Route, WebSocketRoute } from "playwright";

type WireMessage = Parameters<WebSocketRoute["send"]>[0];
const FRAME_HEADER_BYTES = 4;
const WAIT_MS = 15_000;
const POLL_MS = 20;
const PAIR_URL = "**/api/pair";
const HTTP_OK = 200;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

async function until(read: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!read() && Date.now() < deadline) {
    await Bun.sleep(POLL_MS);
  }
  if (!read()) {
    throw new Error(`No ${description} observed through the browser transport.`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  if (isObject(value)) {
    return value;
  }
  return undefined;
}

/** Read documented length-prefixed JSON at the network boundary, including split/coalesced frames. */
function wireReader(): { read(message: WireMessage): unknown[] } {
  let pending = new Uint8Array(0);
  return {
    read(message: WireMessage): unknown[] {
      let bytes: Uint8Array;
      if (typeof message === "string") {
        bytes = encoder.encode(message);
      } else {
        bytes = message;
      }
      const joined = new Uint8Array(pending.length + bytes.length);
      joined.set(pending);
      joined.set(bytes, pending.length);
      const values: unknown[] = [];
      let offset = 0;
      while (offset + FRAME_HEADER_BYTES <= joined.length) {
        const length = new DataView(joined.buffer).getUint32(offset);
        const end = offset + FRAME_HEADER_BYTES + length;
        if (end > joined.length) {
          break;
        }
        values.push(JSON.parse(decoder.decode(joined.subarray(offset + FRAME_HEADER_BYTES, end))));
        offset = end;
      }
      pending = joined.slice(offset);
      return values;
    },
  };
}

/** A genuine request/reply exchange can pause before sending or after the server has answered. */
class HeldExchange {
  readonly #verb: string;
  readonly #seat: string;
  readonly #client: WireMessage[] = [];
  readonly #server: WireMessage[] = [];
  readonly #reader = wireReader();
  readonly replies: unknown[] = [];
  #browser: WebSocketRoute | undefined;
  #upstream: WebSocketRoute | undefined;
  #isRequestHeld: boolean;
  readonly #state: { isReleased: boolean } = { isReleased: false };

  constructor(options: { verb: string; seat: string; shouldPauseRequest: boolean }) {
    this.#verb = options.verb;
    this.#seat = options.seat;
    this.#isRequestHeld = options.shouldPauseRequest;
  }

  matches(value: unknown): boolean {
    const request = objectOf(value);
    return request?.verb === this.#verb && objectOf(request.args)?.seat === this.#seat;
  }

  bind(browser: WebSocketRoute, upstream: WebSocketRoute): void {
    this.#browser = browser;
    this.#upstream = upstream;
  }

  send(message: WireMessage): void {
    if (this.#isRequestHeld) {
      this.#client.push(message);
    } else {
      this.#upstream?.send(message);
    }
  }

  receive(message: WireMessage): boolean {
    if (this.#state.isReleased) {
      return false;
    }
    this.#server.push(message);
    this.replies.push(...this.#reader.read(message));
    return true;
  }

  waitForRequest(): Promise<void> {
    return until(() => this.#browser !== undefined, `${this.#verb} request for ${this.#seat}`);
  }

  waitForReply(): Promise<void> {
    return until(
      () => this.replies.some((reply) => typeof objectOf(reply)?.ok === "boolean"),
      "a real reply",
    );
  }

  sendRequest(): void {
    this.#isRequestHeld = false;
    for (const message of this.#client.splice(0)) {
      this.#upstream?.send(message);
    }
  }

  release(): void {
    this.sendRequest();
    this.#state.isReleased = true;
    for (const message of this.#server.splice(0)) {
      this.#browser?.send(message);
    }
  }
}

function acknowledgeReplies(
  replies: readonly unknown[],
  queues: { readonly pending: string[]; readonly accepted: string[] },
): void {
  for (const reply of replies) {
    const isOk = objectOf(reply)?.ok;
    if (typeof isOk === "boolean") {
      const verb = queues.pending.shift();
      if (isOk === true && verb !== undefined) {
        queues.accepted.push(verb);
      }
    }
  }
}

async function terminalReceipts(page: Page): Promise<{
  hold(options: { verb: string; seat: string; shouldPauseRequest?: boolean }): HeldExchange;
  count(verb: string): number;
  accepted(verb: string): number;
  disconnect(): Promise<void>;
}> {
  const requests: unknown[] = [];
  const accepted: string[] = [];
  const upstreams: WebSocketRoute[] = [];
  let next: HeldExchange | undefined;
  await page.routeWebSocket("**/api/terminal", (browser) => {
    const upstream = browser.connectToServer();
    upstreams.push(upstream);
    const reader = wireReader();
    const replies = wireReader();
    const pending: string[] = [];
    let exchange: HeldExchange | undefined;
    browser.onMessage((message) => {
      const values = reader.read(message);
      requests.push(...values);
      for (const value of values) {
        const verb = objectOf(value)?.verb;
        if (typeof verb === "string") {
          pending.push(verb);
        }
      }
      if (next !== undefined && values.some((value) => next?.matches(value) === true)) {
        exchange = next;
        next = undefined;
        exchange.bind(browser, upstream);
      }
      if (exchange === undefined) {
        upstream.send(message);
      } else {
        exchange.send(message);
      }
    });
    upstream.onMessage((message) => {
      acknowledgeReplies(replies.read(message), { pending, accepted });
      if (exchange === undefined || !exchange.receive(message)) {
        browser.send(message);
      }
    });
  });
  return {
    hold(options: { verb: string; seat: string; shouldPauseRequest?: boolean }): HeldExchange {
      next = new HeldExchange({ ...options, shouldPauseRequest: options.shouldPauseRequest === true });
      return next;
    },
    count: (verb: string): number => requests.filter((value) => objectOf(value)?.verb === verb).length,
    accepted: (verb: string): number => accepted.filter((candidate) => candidate === verb).length,
    async disconnect(): Promise<void> {
      await Promise.all(upstreams.splice(0).map((upstream) => upstream.close()));
      await page.getByRole("button", { name: "Reconnect", exact: true }).waitFor();
    },
  };
}

async function deliverPair(route: Route, response: APIResponse): Promise<void> {
  try {
    await route.fulfill({ response });
  } catch (error) {
    if (route.request().failure() === null) {
      throw error;
    }
  } finally {
    await response.dispose();
  }
}

async function delayPairing(page: Page): Promise<{
  statuses(): number[];
  requests(): number;
  waitForGrant(): Promise<void>;
  release(): Promise<void>;
  stop(): Promise<void>;
}> {
  const statuses: number[] = [];
  const held: { route: Route; response: APIResponse }[] = [];
  let requested = 0;
  let isHolding = true;
  const interceptPair = async (route: Route): Promise<void> => {
    requested += 1;
    const response = await route.fetch();
    statuses.push(response.status());
    if (isHolding && response.status() === HTTP_OK) {
      held.push({ route, response });
    } else {
      await deliverPair(route, response);
    }
  };
  await page.route(PAIR_URL, interceptPair);
  const release = async (): Promise<void> => {
    isHolding = false;
    await Promise.all(held.splice(0).map(({ route, response }) => deliverPair(route, response)));
  };
  return {
    statuses: () => [...statuses],
    requests: () => requested,
    waitForGrant: () => until(() => held.length > 0, "a consumed invitation's successful grant"),
    release,
    async stop(): Promise<void> {
      await release();
      await page.unroute(PAIR_URL, interceptPair);
    },
  };
}

export { delayPairing, terminalReceipts };
