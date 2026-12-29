import type { SessionBindArguments, SessionClearArguments } from "@seatd/protocol/verb-session-identity";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import type { SessionIdentityClientVerbs, SessionReply } from "./session-identity.types.ts";

export function sessionIdentityVerbsOf(connection: SeatdConnection): SessionIdentityClientVerbs {
  return {
    sessionInspect: (seat: string): SessionReply => connection.sendVerb("sessionInspect", { seat }),
    sessionBind: (args: SessionBindArguments): SessionReply =>
      connection.sendVerb("sessionBind", { ...args }),
    sessionClear: (args: SessionClearArguments): SessionReply =>
      connection.sendVerb("sessionClear", { ...args }),
  };
}
