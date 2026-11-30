import { describeError } from "./acp-error.policy.ts";
import type {
  PeerDelivery,
  PeerEnv,
  PeerInbox,
  PeerInboxOptions,
  PeerOutcome,
  PeerWireMessage,
} from "./acp-peer.types.ts";
import { openAcpPeerSocket } from "./acp-peer-socket.adapter.ts";

const DELIVERY_MS = 5000;
const CLOSED = "session closed";
const TIMED_OUT = "session did not accept message in time";
const FAILED = "delivery failed";

type DeliveryPhase = "pending" | "recording" | "giving" | "expired" | "delivered";

/**
 * One peer message's way to `agy`. The deadline can win while it waits, while `agy` opens and while its record is
 * written, never once it is being given. Each `deliver` writes the message's record, then gives it, one attempt at a
 * time; an attempt whose `give` finds it cannot go now leaves it waiting for the next one, its record kept.
 */
class InboxDelivery implements PeerDelivery {
  readonly #result = Promise.withResolvers<PeerOutcome>();
  readonly #deadline: number;
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly #log: ((line: string) => void) | undefined;
  #phase: DeliveryPhase = "pending";
  #dropDetail: string | undefined;
  #attempts: Promise<boolean> = Promise.resolve(false);
  #observeDrop: ((detail: string) => void) | undefined;

  constructor(timeoutMs: number, log?: (line: string) => void) {
    this.#deadline = performance.now() + timeoutMs;
    this.#log = log;
    this.#timer = setTimeout(() => this.drop(TIMED_OUT), timeoutMs);
  }

  get outcome(): Promise<PeerOutcome> {
    return this.#result.promise;
  }

  isExpired(): boolean {
    if (performance.now() >= this.#deadline) {
      this.drop(TIMED_OUT);
    }
    return this.#phase === "expired";
  }

  onDrop(observe: (detail: string) => void): void {
    if (this.#phase === "expired") {
      observe(this.#dropDetail ?? TIMED_OUT);
      return;
    }
    this.#observeDrop = observe;
    if (performance.now() >= this.#deadline) {
      this.drop(TIMED_OUT);
    }
  }

  deliver(record: () => Promise<void>, give: () => boolean): Promise<boolean> {
    const attempt = this.#attempts.then(() => this.#attempt(record, give));
    this.#attempts = attempt;
    return attempt;
  }

  async #attempt(record: () => Promise<void>, give: () => boolean): Promise<boolean> {
    if (this.isExpired() || this.#phase === "delivered") {
      return false;
    }
    this.#phase = "recording";
    try {
      await record();
    } catch (error: unknown) {
      this.#log?.(`seatd-pipe: peer message record failed: ${describeError(error)}`);
      this.drop(FAILED);
      return false;
    }
    if (this.isExpired()) {
      return false;
    }
    this.#phase = "giving";
    let isGiven: boolean;
    try {
      isGiven = give();
    } catch (error: unknown) {
      this.#log?.(`seatd-pipe: peer message handoff failed: ${describeError(error)}`);
      isGiven = false;
      this.#phase = "recording";
      this.drop(FAILED);
    }
    if (this.#phase !== "giving") {
      return false;
    }
    if (!isGiven) {
      this.#phase = "pending";
      return false;
    }
    clearTimeout(this.#timer);
    this.#phase = "delivered";
    this.#result.resolve({ status: "delivered" });
    return true;
  }

  drop(detail: string): void {
    if (this.#phase === "expired" || this.#phase === "delivered" || this.#phase === "giving") {
      return;
    }
    clearTimeout(this.#timer);
    this.#phase = "expired";
    this.#dropDetail = detail;
    this.#result.resolve({ status: "dropped", detail });
    this.#observeDrop?.(detail);
  }
}

/** The peer messages still on their way, each with the outcome its receipt will carry. */
interface PeerDeliveries {
  /** A delivery for `message`, handed to `enqueue`; the outcome its receipt carries. */
  accept(message: PeerWireMessage, enqueue: (delivery: PeerDelivery) => void): Promise<PeerOutcome>;
  /** Drops every message still on its way, as the session closes. */
  dropAll(): void;
}

function createPeerDeliveries(timeoutMs: number = DELIVERY_MS, log?: (line: string) => void): PeerDeliveries {
  const pending = new Set<InboxDelivery>();
  return {
    accept: (_message: PeerWireMessage, enqueue: (delivery: PeerDelivery) => void): Promise<PeerOutcome> => {
      const delivery = new InboxDelivery(timeoutMs, log);
      pending.add(delivery);
      try {
        enqueue(delivery);
      } catch (error: unknown) {
        log?.(`seatd-pipe: peer message enqueue failed: ${describeError(error)}`);
        delivery.drop(FAILED);
      }
      return delivery.outcome.finally(() => pending.delete(delivery));
    },
    dropAll: (): void => {
      for (const delivery of pending) {
        delivery.drop(CLOSED);
      }
    },
  };
}

function defaultSessionsOf(home: string | undefined): string | undefined {
  if (home !== undefined && home.length > 0) {
    return `${home}/.claude/sessions`;
  }
  return undefined;
}

async function openAcpPeerInbox(
  env: PeerEnv,
  options: PeerInboxOptions & {
    readonly pid: number;
    readonly sessionsDir: string | undefined;
    readonly timeoutMs?: number | undefined;
  },
): Promise<PeerInbox | undefined> {
  const { sessionsDir } = options;
  if (sessionsDir === undefined) {
    return undefined;
  }
  const deliveries = createPeerDeliveries(options.timeoutMs, options.log);
  const socket = await openAcpPeerSocket({
    runtimeDir: env.XDG_RUNTIME_DIR,
    sessionsDir,
    defaultSessionsDir: defaultSessionsOf(env.HOME),
    pid: options.pid,
    log: options.log,
    onMessage: (message: PeerWireMessage): Promise<PeerOutcome> =>
      deliveries.accept(message, (delivery: PeerDelivery): void => options.enqueue(message, delivery)),
  });
  if (socket === undefined) {
    return undefined;
  }
  let closeStarted = false;
  const beginShutdown = (): void => {
    if (closeStarted) {
      return;
    }
    closeStarted = true;
    socket.beginShutdown();
    deliveries.dropAll();
  };
  return {
    socketPath: socket.socketPath,
    beginShutdown,
    close: (): Promise<void> => {
      beginShutdown();
      return socket.close();
    },
    closeSync: (): void => {
      beginShutdown();
      socket.closeSync?.();
    },
  };
}

export type { PeerDeliveries };
export { createPeerDeliveries, openAcpPeerInbox };
