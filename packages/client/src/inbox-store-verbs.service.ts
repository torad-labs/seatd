import type { Result } from "@seatd/protocol/protocol-result";
import type { InboxStatusResult } from "@seatd/protocol/verb-inbox-status";
import type { ResolveSessionArguments, ResolveSessionResult } from "@seatd/protocol/verb-resolve-session";
import type { ClientFailure } from "./client-failure.ts";
import type { InboxStoreClientVerbs } from "./inbox-store-verbs.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

function inboxStoreVerbsOf(connection: SeatdConnection): InboxStoreClientVerbs {
  return {
    resolveSession: (ref: ResolveSessionArguments): Promise<Result<ResolveSessionResult, ClientFailure>> =>
      connection.sendVerb("resolveSession", { ...ref }),
    inboxStatus: (seat: string, id: string): Promise<Result<InboxStatusResult, ClientFailure>> =>
      connection.sendVerb("inboxStatus", { seat, id }),
  };
}

export { inboxStoreVerbsOf };
