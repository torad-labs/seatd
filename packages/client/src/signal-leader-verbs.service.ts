import type { Result } from "@seatd/protocol/protocol-result";
import {
  type LeaderSignal,
  SIGNAL_LEADER_CAPABILITY,
  type SignalLeaderResult,
} from "@seatd/protocol/verb-signal-leader";
import { type ClientFailure, refusedFailure } from "./client-failure.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import type { SignalLeaderClientVerbs } from "./signal-leader-verbs.types.ts";

/** What a caller does when the running daemon lacks the verb: the daemon is the older of the two. */
const OLDER_DAEMON_REASON =
  "the running daemon is older than this command and does not know signal: upgrade it, or restart it so it runs the installed build";

export function signalLeaderVerbsOf(connection: SeatdConnection): SignalLeaderClientVerbs {
  return {
    signalLeader: (
      seat: string,
      signal: LeaderSignal,
    ): Promise<Result<SignalLeaderResult, ClientFailure>> => {
      if (!connection.hello.capabilities.includes(SIGNAL_LEADER_CAPABILITY)) {
        return Promise.resolve({ ok: false, error: refusedFailure("MALFORMED", OLDER_DAEMON_REASON) });
      }
      return connection.sendVerb("signalLeader", { seat, signal });
    },
  };
}
