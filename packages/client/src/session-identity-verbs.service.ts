import {
  SESSION_IDENTITY_CAPABILITY,
  type SessionBindArguments,
  type SessionClearArguments,
} from "@seatd/protocol/verb-session-identity";
import { refusedFailure } from "./client-failure.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import type { SessionIdentityClientVerbs, SessionReply } from "./session-identity.types.ts";

export function sessionIdentityVerbsOf(connection: SeatdConnection): SessionIdentityClientVerbs {
  const unsupported = (): SessionReply =>
    Promise.resolve({
      ok: false,
      error: refusedFailure("MALFORMED", `daemon does not advertise ${SESSION_IDENTITY_CAPABILITY}`),
    });
  const hasCapability = (): boolean => connection.hello.capabilities.includes(SESSION_IDENTITY_CAPABILITY);
  return {
    sessionInspect: (seat: string): SessionReply => {
      if (!hasCapability()) {
        return unsupported();
      }
      return connection.sendVerb("sessionInspect", { seat });
    },
    sessionBind: (args: SessionBindArguments): SessionReply => {
      if (!hasCapability()) {
        return unsupported();
      }
      return connection.sendVerb("sessionBind", { ...args });
    },
    sessionClear: (args: SessionClearArguments): SessionReply => {
      if (!hasCapability()) {
        return unsupported();
      }
      return connection.sendVerb("sessionClear", { ...args });
    },
  };
}
