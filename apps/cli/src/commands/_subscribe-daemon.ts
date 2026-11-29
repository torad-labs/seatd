import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";

/**
 * The stand-in daemon `subscribe` is run against: it answers the handshake and the subscribe, then sends
 * the subscriber the events the scenario names, over a real unix socket, so the stream that ends is a
 * stream the client actually held.
 */

const HELLO: JsonValue = {
  ok: true,
  result: { authenticated: true, protocolVersion: 1, capabilities: [], writeEnc: ["latin1", "base64"] },
};

function sendFrame(socket: Bun.Socket<undefined>, payload: JsonValue): void {
  const encoded = encodeFrame(payload);
  if (encoded.ok) {
    socket.write(encoded.value);
  }
}

/** The seat a subscribe names, or nothing when the request is no subscribe this daemon can answer. */
function subscribedSeatOf(request: JsonObject): string | undefined {
  if (request.verb !== "subscribe" || !isJsonObjectValue(request.args)) {
    return undefined;
  }
  const { seat } = request.args;
  if (typeof seat !== "string") {
    return undefined;
  }
  return seat;
}

export interface SubscribeScenario {
  /** The folder the daemon listens in, at `seatd.sock`, where the command looks for it. */
  readonly root: string;
  /** What the daemon answers the subscribe with, when it is not the acknowledgement. */
  readonly refusal?: JsonValue;
  /** The events it sends right after the acknowledgement, by the name each has on the wire. */
  readonly events: readonly string[];
  /** True when it ends the connection after those events, as a daemon that restarts does. */
  readonly isHangingUp: boolean;
}

export interface SubscribeDaemon {
  /** Sends the subscriber one more event. */
  sendEvent(name: string): void;
  /** Ends the subscriber's connection. */
  hangUp(): void;
  stop(): void;
}

/** A daemon that takes one subscriber and sends it what the scenario says. */
export function startSubscribeDaemon(scenario: SubscribeScenario): SubscribeDaemon {
  const decoder = new FrameDecoder();
  let subscriber: { readonly socket: Bun.Socket<undefined>; readonly seat: string } | undefined;
  const sendEvent = (name: string): void => {
    if (subscriber !== undefined) {
      sendFrame(subscriber.socket, { type: "event", event: name, seat: subscriber.seat });
    }
  };
  const answer = (socket: Bun.Socket<undefined>, request: JsonObject): void => {
    if (typeof request.token === "string") {
      sendFrame(socket, HELLO);
      return;
    }
    const seat = subscribedSeatOf(request);
    if (seat === undefined) {
      return;
    }
    if (scenario.refusal !== undefined) {
      sendFrame(socket, scenario.refusal);
      return;
    }
    subscriber = { socket, seat };
    sendFrame(socket, { ok: true, result: { subscribed: true, seat } });
    for (const name of scenario.events) {
      sendEvent(name);
    }
    if (scenario.isHangingUp) {
      socket.end();
    }
  };
  const server = Bun.listen({
    unix: `${scenario.root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            answer(socket, frame.payload);
          }
        }
      },
    },
  });
  return {
    sendEvent,
    hangUp(): void {
      subscriber?.socket.end();
    },
    stop(): void {
      server.stop(true);
    },
  };
}
