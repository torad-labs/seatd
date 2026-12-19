import { isCapabilityAdvertised } from "@seatd/protocol/capabilities";
import { err, type Result } from "@seatd/protocol/protocol-result";
import {
  SUBSCRIBE_EVENTS_CAPABILITY,
  type SubscribeEventsAck,
  type SubscribeEventsArguments,
} from "@seatd/protocol/verb-subscribe-events";
import { type ClientFailure, refusedFailure } from "./client-failure.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import type { SubscribeEventsClientVerbs } from "./subscribe-events-verbs.types.ts";
import { argsOf } from "./verb-arguments.policy.ts";

export function subscribeEventsVerbsOf(connection: SeatdConnection): SubscribeEventsClientVerbs {
  return {
    subscribeEvents(request: SubscribeEventsArguments): Promise<Result<SubscribeEventsAck, ClientFailure>> {
      if (!isCapabilityAdvertised(connection.hello.capabilities, SUBSCRIBE_EVENTS_CAPABILITY)) {
        return Promise.resolve(
          err(refusedFailure("BACKEND_DENIED", `daemon does not offer ${SUBSCRIBE_EVENTS_CAPABILITY}`)),
        );
      }
      if (request.scope === "group") {
        return connection.sendVerb("subscribeEvents", argsOf({ scope: "group", group: request.group }));
      }
      return connection.sendVerb("subscribeEvents", argsOf({ scope: "all" }));
    },
  };
}
