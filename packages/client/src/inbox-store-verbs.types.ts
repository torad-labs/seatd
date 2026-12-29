import type { Result } from "@seatd/protocol/protocol-result";
import type { InboxStatusResult } from "@seatd/protocol/verb-inbox-status";
import type { ResolveSessionArguments, ResolveSessionResult } from "@seatd/protocol/verb-resolve-session";
import type { ClientFailure } from "./client-failure.ts";

/** The turn inbox's two reads on `seatd.sock`, behind `durable-inbox`. */
export interface InboxStoreClientVerbs {
  /**
   * A session reference turned into the live seat that runs it, its run and its socket, or a refusal by name in
   * the result: `session-not-held` for a session seatd does not run, which no client types into by other means.
   */
  resolveSession(ref: ResolveSessionArguments): Promise<Result<ResolveSessionResult, ClientFailure>>;
  /** An item's stored answers, read from the store alone, for a seat that has no socket. */
  inboxStatus(seat: string, id: string): Promise<Result<InboxStatusResult, ClientFailure>>;
}
