import type { Result } from "@seatd/protocol/protocol-result";
import type { SubscribeEventsAck, SubscribeEventsArguments } from "@seatd/protocol/verb-subscribe-events";
import type { ClientFailure } from "./client-failure.ts";

/** `subscribeEvents`, behind `subscribe-events`. */
export interface SubscribeEventsClientVerbs {
  /**
   * Opens a group-scoped or daemon-wide push event stream behind `subscribe-events`. Refused locally
   * with `BACKEND_DENIED` against an older daemon that does not advertise `subscribe-events`.
   */
  subscribeEvents(request: SubscribeEventsArguments): Promise<Result<SubscribeEventsAck, ClientFailure>>;
}
