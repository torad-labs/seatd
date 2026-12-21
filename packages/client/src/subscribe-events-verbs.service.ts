import { isCapabilityAdvertised } from "@seatd/protocol/capabilities";
import { err, type Result } from "@seatd/protocol/protocol-result";
import {
  SUBSCRIBE_EVENTS_FILTER_CAPABILITY,
  writeSubscribeEventsFilter,
} from "@seatd/protocol/subscribe-events-filter";
import {
  SUBSCRIBE_EVENTS_CAPABILITY,
  type SubscribeEventsAck,
  type SubscribeEventsArguments,
} from "@seatd/protocol/verb-subscribe-events";
import { type ClientFailure, refusedFailure } from "./client-failure.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import type { SubscribeEventsClientVerbs } from "./subscribe-events-verbs.types.ts";
import { argsOf } from "./verb-arguments.policy.ts";

/** The capability a request needs: a filter needs the daemon to apply it, since an older one would ignore it. */
function missingCapability(
  connection: SeatdConnection,
  request: SubscribeEventsArguments,
): typeof SUBSCRIBE_EVENTS_CAPABILITY | typeof SUBSCRIBE_EVENTS_FILTER_CAPABILITY | undefined {
  const { capabilities } = connection.hello;
  if (!isCapabilityAdvertised(capabilities, SUBSCRIBE_EVENTS_CAPABILITY)) {
    return SUBSCRIBE_EVENTS_CAPABILITY;
  }
  if (
    request.filter !== undefined &&
    !isCapabilityAdvertised(capabilities, SUBSCRIBE_EVENTS_FILTER_CAPABILITY)
  ) {
    return SUBSCRIBE_EVENTS_FILTER_CAPABILITY;
  }
  return undefined;
}

export function subscribeEventsVerbsOf(connection: SeatdConnection): SubscribeEventsClientVerbs {
  return {
    subscribeEvents(request: SubscribeEventsArguments): Promise<Result<SubscribeEventsAck, ClientFailure>> {
      const missing = missingCapability(connection, request);
      if (missing !== undefined) {
        return Promise.resolve(err(refusedFailure("BACKEND_DENIED", `daemon does not offer ${missing}`)));
      }
      const filter = writeSubscribeEventsFilter(request.filter);
      if (request.scope === "group") {
        return connection.sendVerb(
          "subscribeEvents",
          argsOf({ scope: "group", group: request.group, ...filter }),
        );
      }
      return connection.sendVerb("subscribeEvents", argsOf({ scope: "all", ...filter }));
    },
  };
}
