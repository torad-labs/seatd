import { isCapabilityAdvertised } from "@seatd/protocol/capabilities";
import type { SubscribeAck } from "@seatd/protocol/messages.types";
import { err, type Result } from "@seatd/protocol/protocol-result";
import { SILENT_FOR_CAPABILITY } from "@seatd/protocol/seat-silence";
import { ACTIVITY_WAIT_CAPABILITY } from "@seatd/protocol/verbs-messaging";
import { SUBSCRIBE_FILTER_CAPABILITY } from "@seatd/protocol/verbs-streams";
import { type ClientFailure, refusedFailure } from "./client-failure.ts";
import type { SubscribeOptions } from "./seatd-client.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import { argsOf } from "./verb-arguments.policy.ts";

/**
 * Subscribes to one seat's events. A daemon that does not list `silent-for` or `subscribe-filter` would ignore
 * those options rather than enforce them, so against one the call is refused here.
 */
export function subscribeOn(
  connection: SeatdConnection,
  seat: string,
  options: SubscribeOptions = {},
): Promise<Result<SubscribeAck, ClientFailure>> {
  const { silentForMs } = options;
  if (
    options.shouldWatchActivity === true &&
    !isCapabilityAdvertised(connection.hello.capabilities, ACTIVITY_WAIT_CAPABILITY)
  ) {
    return Promise.resolve(
      err(refusedFailure("BACKEND_DENIED", `daemon does not offer ${ACTIVITY_WAIT_CAPABILITY}`)),
    );
  }
  if (
    silentForMs !== undefined &&
    !isCapabilityAdvertised(connection.hello.capabilities, SILENT_FOR_CAPABILITY)
  ) {
    return Promise.resolve(
      err(refusedFailure("BACKEND_DENIED", `daemon does not offer ${SILENT_FOR_CAPABILITY}`)),
    );
  }
  if (
    options.events !== undefined &&
    !isCapabilityAdvertised(connection.hello.capabilities, SUBSCRIBE_FILTER_CAPABILITY)
  ) {
    return Promise.resolve(
      err(refusedFailure("BACKEND_DENIED", `daemon does not offer ${SUBSCRIBE_FILTER_CAPABILITY}`)),
    );
  }
  let events: string[] | undefined;
  if (options.events !== undefined) {
    events = [...options.events];
  }
  return connection.sendVerb(
    "subscribe",
    argsOf({
      seat,
      ...(options.isExitDetailed === true && { exitDetail: true }),
      silentForMs,
      activity: options.shouldWatchActivity,
      events,
    }),
  );
}
