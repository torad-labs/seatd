import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import { ERROR_CODE } from "@seatd/protocol/error-codes";
import type { ManagedReply, ManagedRequest } from "@seatd/protocol/managed-pipes";
import { withDaemon } from "./daemon-connection.adapter.ts";
import type { Limit } from "./endpoint-wait.adapter.ts";

class DaemonRefusal extends Error {
  /** The daemon cannot read the request or does not offer what it asks for, so the same one is refused again. */
  readonly isMalformed: boolean;

  constructor(refusal: { readonly error: string; readonly reason: string }) {
    super(refusal.reason);
    this.isMalformed = refusal.error === ERROR_CODE.malformed;
  }
}

function command<R extends ManagedRequest>(
  root: string,
  request: R,
  limit?: Limit,
): Promise<ManagedReply<R["op"]>> {
  async function execute(client: SeatdClient): Promise<ManagedReply<R["op"]>> {
    const reply = await managed(client, request);
    if (reply.ok) {
      return reply.value;
    }
    if (reply.error.kind === "refused") {
      throw new DaemonRefusal(reply.error);
    }
    if (reply.error.kind === "protocol") {
      throw new DaemonRefusal({ error: ERROR_CODE.malformed, reason: reply.error.reason });
    }
    throw new Error("managed command outcome unknown");
  }
  return withDaemon(root, execute, limit);
}

export { command, DaemonRefusal };
