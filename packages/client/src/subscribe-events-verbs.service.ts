import { isCapabilityAdvertised } from "@seatd/protocol/capabilities";
import { err, type Result } from "@seatd/protocol/protocol-result";
import {
  SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY,
  SUBSCRIBE_EVENTS_FILTER_CAPABILITY,
  type SubscribeEventsFilter,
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

/** Whether the filter narrows the stream, apart from what it adds. */
function isNarrowing(filter: SubscribeEventsFilter): boolean {
  return filter.kinds !== undefined || filter.requester !== undefined;
}

/**
 * The capability a request needs and the daemon lacks. A filter and the assessed state each need the daemon to apply
 * them, since an older one would ignore the field and answer as if it had.
 */
function missingCapability(
  connection: SeatdConnection,
  request: SubscribeEventsArguments,
): string | undefined {
  const { capabilities } = connection.hello;
  const { filter } = request;
  const needed = [SUBSCRIBE_EVENTS_CAPABILITY];
  if (filter !== undefined && isNarrowing(filter)) {
    needed.push(SUBSCRIBE_EVENTS_FILTER_CAPABILITY);
  }
  if (filter?.assessed === true) {
    needed.push(SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY);
  }
  return needed.find((capability) => !isCapabilityAdvertised(capabilities, capability));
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
