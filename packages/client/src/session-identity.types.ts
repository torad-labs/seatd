import type { Result } from "@seatd/protocol/protocol-result";
import type {
  SessionBindArguments,
  SessionClearArguments,
  SessionInspection,
} from "@seatd/protocol/verb-session-identity";
import type { ClientFailure } from "./client-failure.ts";

export type SessionReply = Promise<Result<SessionInspection, ClientFailure>>;
export interface SessionIdentityClientVerbs {
  sessionInspect(seat: string): SessionReply;
  sessionBind(args: SessionBindArguments): SessionReply;
  sessionClear(args: SessionClearArguments): SessionReply;
}
