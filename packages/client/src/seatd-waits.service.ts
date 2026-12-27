import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, type Result } from "@seatd/protocol/protocol-result";
import type { VerbName, VerbResultMap } from "@seatd/protocol/verb-set.types";
import { type ClientFailure, closedFailure } from "./client-failure.ts";
import {
  type ConnectionOptions,
  openSeatdConnection,
  type SeatdConnection,
  type VerbRead,
} from "./seatd-connection.service.ts";

// An isolated admission tests the incumbent synchronously with the following native Stop.
// Keep that pair on the ordered connection. Only a native launch can wait for a retiring owner.
const LAUNCHES = new Set(["spawn", "start", "resume", "restart", "respawn"]);

interface WaitOwner {
  readonly primary: SeatdConnection;
  readonly options: ConnectionOptions;
  readonly lifetime: AbortSignal;
  readonly opening: Map<AbortController, string>;
  readonly preparing: Map<string, Promise<void>>;
}

interface WaitingCall<Value> {
  readonly verb: string;
  readonly args: JsonObject | undefined;
  send(connection: SeatdConnection): Promise<Result<Value, ClientFailure>>;
}

/** Give successive calls of the same kind to a seat their turn to write, without waiting for a reply. */
function dispatchTurn(owner: WaitOwner, key: string): { prior: Promise<void> | undefined; release(): void } {
  const prior = owner.preparing.get(key);
  const { promise, resolve } = Promise.withResolvers<void>();
  owner.preparing.set(key, promise);
  return {
    prior,
    release(): void {
      if (owner.preparing.get(key) === promise) {
        owner.preparing.delete(key);
      }
      resolve();
    },
  };
}

/** Keep each protocol-1 wait off the ordered connection that must still accept Stop and messages. */
async function independently<Value>(
  owner: WaitOwner,
  call: WaitingCall<Value>,
): Promise<Result<Value, ClientFailure>> {
  const opening = new AbortController();
  const seat = call.args?.seat;
  if (typeof seat === "string" && LAUNCHES.has(call.verb)) {
    owner.opening.set(opening, seat);
  }
  const signal = AbortSignal.any([opening.signal, owner.lifetime]);
  const turn = dispatchTurn(owner, JSON.stringify([call.verb, seat]));
  if (turn.prior !== undefined) {
    await turn.prior;
  }
  const opened = await openSeatdConnection({ ...owner.options, signal });
  owner.opening.delete(opening);
  if (!opened.ok) {
    turn.release();
    return opened;
  }
  const waiting = opened.value;
  const cancel = (): void => waiting.close();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted || !owner.primary.isOpen) {
      return err(closedFailure(`the ${call.verb} wait ended before dispatch`));
    }
    // No fallback. A lost reply may mean the write already took effect.
    const pending = call.send(waiting);
    turn.release();
    return await pending;
  } finally {
    turn.release();
    signal.removeEventListener("abort", cancel);
    waiting.close();
  }
}

function route<Value>(owner: WaitOwner, call: WaitingCall<Value>): Promise<Result<Value, ClientFailure>> {
  const { verb, args } = call;
  if (!owner.primary.isOpen || owner.lifetime.aborted) {
    return errClosed(owner.primary);
  }
  if ((verb === "stop" || verb === "kill") && args?.episodeLabel === undefined) {
    // A stop sent before a new socket authenticates must also cancel the unsent launch.
    // After dispatch the daemon owns the launch and its normal stop/kill ordering applies.
    for (const [opening, seat] of owner.opening) {
      if (seat === args?.seat) {
        opening.abort();
      }
    }
  }
  const waitsForStatus =
    verb === "deliveryStatus" && typeof args?.timeoutMs === "number" && args.timeoutMs > 0;
  if (
    LAUNCHES.has(verb) ||
    verb === "recover" ||
    verb === "submit" ||
    verb === "pipeControl" ||
    waitsForStatus
  ) {
    return independently(owner, call);
  }
  return call.send(owner.primary);
}

function errClosed(primary: SeatdConnection): Promise<Result<never, ClientFailure>> {
  return Promise.resolve(err(primary.failure ?? closedFailure("the client was closed")));
}

/** Only the public client multiplexes requests. A dedicated call never recursively opens another socket. */
export function withWaitingConnections(
  primary: SeatdConnection,
  options: ConnectionOptions & { readonly lifetime: AbortSignal },
): SeatdConnection {
  const owner: WaitOwner = {
    primary,
    options,
    lifetime: options.lifetime,
    opening: new Map(),
    preparing: new Map(),
  };
  return {
    ...primary,
    get isOpen(): boolean {
      return primary.isOpen;
    },
    get failure(): ClientFailure | undefined {
      return primary.failure;
    },
    sendVerb<Name extends VerbName>(
      verb: Name,
      args?: JsonObject,
    ): Promise<Result<VerbResultMap[Name], ClientFailure>> {
      return route(owner, {
        verb,
        args,
        send: (connection: SeatdConnection) => connection.sendVerb(verb, args),
      });
    },
    sendVerbReadBy<Value>(verb: string, request: VerbRead<Value>): Promise<Result<Value, ClientFailure>> {
      return route(owner, {
        verb,
        args: request.args,
        send: (connection: SeatdConnection) => connection.sendVerbReadBy(verb, request),
      });
    },
  };
}
