import type { Result } from "@seatd/protocol/protocol-result";
import type { SubscribeEventsAck, SubscribeEventsArguments } from "@seatd/protocol/verb-subscribe-events";
import type { ClientFailure } from "./client-failure.ts";

/** `subscribeEvents`, behind `subscribe-events`. */
export interface SubscribeEventsClientVerbs {
  /**
   * Opens a group-scoped or daemon-wide push event stream behind `subscribe-events`, narrowed by `filter` when the
   * request names one. Refused locally with `BACKEND_DENIED` against an older daemon that does not advertise
   * `subscribe-events`, or, for a filtered request, `subscribe-events-filter`: such a daemon would ignore the
   * filter and send everything.
   */
  subscribeEvents(request: SubscribeEventsArguments): Promise<Result<SubscribeEventsAck, ClientFailure>>;
}
