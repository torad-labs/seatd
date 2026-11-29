import type { Result } from "@seatd/protocol/protocol-result";
import type { InboxStatusResult } from "@seatd/protocol/verb-inbox-status";
import {
  DURABLE_INBOX_CAPABILITY,
  type ResolveSessionArguments,
  type ResolveSessionResult,
} from "@seatd/protocol/verb-resolve-session";
import { type ClientFailure, refusedFailure } from "./client-failure.ts";
import type { InboxStoreClientVerbs } from "./inbox-store-verbs.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

/** The name a call that needs revision 2 fails by against an older daemon (35-durable-turn-inbox.md section 6.8). */
const DAEMON_TOO_OLD = "daemon-too-old";

function tooOld(): Promise<Result<never, ClientFailure>> {
  return Promise.resolve({
    ok: false,
    error: refusedFailure(
      "MALFORMED",
      `${DAEMON_TOO_OLD}: the daemon does not advertise ${DURABLE_INBOX_CAPABILITY}`,
    ),
  });
}

function inboxStoreVerbsOf(connection: SeatdConnection): InboxStoreClientVerbs {
  const isServed = (): boolean => connection.hello.capabilities.includes(DURABLE_INBOX_CAPABILITY);
  return {
    resolveSession: (ref: ResolveSessionArguments): Promise<Result<ResolveSessionResult, ClientFailure>> => {
      if (!isServed()) {
        return tooOld();
      }
      return connection.sendVerb("resolveSession", { ...ref });
    },
    inboxStatus: (seat: string, id: string): Promise<Result<InboxStatusResult, ClientFailure>> => {
      if (!isServed()) {
        return tooOld();
      }
      return connection.sendVerb("inboxStatus", { seat, id });
    },
  };
}

export { inboxStoreVerbsOf };
