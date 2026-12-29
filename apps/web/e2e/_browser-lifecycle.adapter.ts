import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Page, Route, WebSocketRoute } from "playwright";
import { Observed } from "./_browser-observed.adapter.ts";
import { deliver, type HeldResponse } from "./_browser-reconnect.adapter.ts";
import { RosterHold } from "./_browser-roster-hold.adapter.ts";
import { readFrames } from "./_terminal-resize.adapter.ts";

type WireMessage = Parameters<WebSocketRoute["send"]>[0];
const PAIR_URL = "**/api/pair";
const HTTP_OK = 200;

function objectOf(value: JsonValue | undefined): JsonObject | undefined {
  if (isJsonObjectValue(value)) {
    return value;
  }
  return undefined;
}

/** A genuine request/reply exchange can pause before sending or after the server has answered. */
class HeldExchange {
  readonly #verb: string;
  readonly #seat: string;
  readonly #client: WireMessage[] = [];
  readonly #server: WireMessage[] = [];
  readonly #decoder = new FrameDecoder();
  readonly replies: JsonValue[] = [];
  readonly #observed = new Observed();
  #browser: WebSocketRoute | undefined;
  #upstream: WebSocketRoute | undefined;
  #isRequestHeld: boolean;
  readonly #state: { isReleased: boolean } = { isReleased: false };

  constructor(options: { verb: string; seat: string; shouldPauseRequest: boolean }) {
    this.#verb = options.verb;
    this.#seat = options.seat;
    this.#isRequestHeld = options.shouldPauseRequest;
  }

  matches(value: JsonValue): boolean {
    const request = objectOf(value);
    return request?.verb === this.#verb && objectOf(request.args)?.seat === this.#seat;
  }

  bind(browser: WebSocketRoute, upstream: WebSocketRoute): void {
    this.#browser = browser;
    this.#upstream = upstream;
    this.#observed.changed();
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
    this.replies.push(...readFrames(message, this.#decoder));
    this.#observed.changed();
    return true;
  }

  waitForRequest(): Promise<void> {
    return this.#observed.when(
      () => this.#browser !== undefined,
      `the browser to send its ${this.#verb} request for ${this.#seat}`,
    );
  }

  waitForReply(): Promise<void> {
    return this.#observed.when(
      () => this.replies.some((reply) => typeof objectOf(reply)?.ok === "boolean"),
      `a real reply to the ${this.#verb} request for ${this.#seat}`,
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

function verbsOf(values: readonly JsonValue[]): string[] {
  return values.flatMap((value) => {
    const verb = objectOf(value)?.verb;
    if (typeof verb === "string") {
      return [verb];
    }
    return [];
  });
}

function isRosterPoll(value: JsonValue): boolean {
  return objectOf(value)?.verb === "list";
}

function claims(held: HeldExchange | undefined, values: readonly JsonValue[]): held is HeldExchange {
  return held !== undefined && values.some((value) => held.matches(value));
}

function acknowledgeReplies(
  replies: readonly JsonValue[],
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
  holdRoster(): void;
  count(verb: string): number;
  accepted(verb: string): number;
  disconnect(): Promise<void>;
}> {
  const requests: JsonValue[] = [];
  const accepted: string[] = [];
  const upstreams: WebSocketRoute[] = [];
  let next: HeldExchange | undefined;
  const roster = new RosterHold();
  await page.routeWebSocket("**/api/terminal", (browser) => {
    const upstream = browser.connectToServer();
    upstreams.push(upstream);
    const sent = new FrameDecoder();
    const received = new FrameDecoder();
    const pending: string[] = [];
    let exchange: HeldExchange | undefined;
    browser.onMessage((message) => {
      const values = readFrames(message, sent);
      requests.push(...values);
      pending.push(...verbsOf(values));
      if (roster.waits(browser, values.some(isRosterPoll))) {
        return;
      }
      if (claims(next, values)) {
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
      acknowledgeReplies(readFrames(message, received), { pending, accepted });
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
    holdRoster(): void {
      roster.hold();
    },
    count: (verb: string): number => requests.filter((value) => objectOf(value)?.verb === verb).length,
    accepted: (verb: string): number => accepted.filter((candidate) => candidate === verb).length,
    async disconnect(): Promise<void> {
      await Promise.all(upstreams.splice(0).map((upstream) => upstream.close()));
      await page.getByRole("button", { name: "Reconnect", exact: true }).waitFor();
    },
  };
}

async function delayPairing(page: Page): Promise<{
  statuses(): number[];
  requests(): number;
  waitForGrant(): Promise<void>;
  release(): Promise<void>;
  stop(): Promise<void>;
}> {
  const statuses: number[] = [];
  const held: HeldResponse[] = [];
  const observed = new Observed();
  let requested = 0;
  let isHolding = true;
  const interceptPair = async (route: Route): Promise<void> => {
    requested += 1;
    const response = await route.fetch();
    statuses.push(response.status());
    if (isHolding && response.status() === HTTP_OK) {
      held.push({ route, response });
      observed.changed();
    } else {
      await deliver({ route, response });
    }
  };
  await page.route(PAIR_URL, interceptPair);
  const release = async (): Promise<void> => {
    isHolding = false;
    await Promise.all(held.splice(0).map(deliver));
  };
  return {
    statuses: () => [...statuses],
    requests: () => requested,
    waitForGrant: () => observed.when(() => held.length > 0, "a consumed invitation's successful grant"),
    release,
    async stop(): Promise<void> {
      await release();
      await page.unroute(PAIR_URL, interceptPair);
    },
  };
}

export { delayPairing, terminalReceipts };
