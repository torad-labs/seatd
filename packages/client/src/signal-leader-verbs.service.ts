import type { Result } from "@seatd/protocol/protocol-result";
import {
  type LeaderSignal,
  SIGNAL_LEADER_CAPABILITY,
  type SignalLeaderResult,
} from "@seatd/protocol/verb-signal-leader";
import type { ClientFailure } from "./client-failure.ts";
import { unadvertisedFailure } from "./launch-capabilities.service.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import type { SignalLeaderClientVerbs } from "./signal-leader-verbs.types.ts";

export function signalLeaderVerbsOf(connection: SeatdConnection): SignalLeaderClientVerbs {
  return {
    signalLeader: (
      seat: string,
      signal: LeaderSignal,
    ): Promise<Result<SignalLeaderResult, ClientFailure>> => {
      if (!connection.hello.capabilities.includes(SIGNAL_LEADER_CAPABILITY)) {
        return Promise.resolve({ ok: false, error: unadvertisedFailure(SIGNAL_LEADER_CAPABILITY) });
      }
      return connection.sendVerb("signalLeader", { seat, signal });
    },
  };
}
