import type { Result } from "@seatd/protocol/protocol-result";
import type { LeaderSignal, SignalLeaderResult } from "@seatd/protocol/verb-signal-leader";
import type { ClientFailure } from "./client-failure.ts";

/** `signalLeader`, behind `signal-leader`. */
export interface SignalLeaderClientVerbs {
  /**
   * Sends one signal, by name, to the seat's leader process, as `kill -SIGNAL <pid>` would, by the life of the process
   * the daemon recorded as its leader and never by its number alone. The answer's `delivery` says what became of it:
   * only `sent` means the signal was taken; `gone`, `refused` and `unknown` mean nothing was sent. Refused before
   * sending to a daemon whose hello lacks `signal-leader`.
   */
  signalLeader(seat: string, signal: LeaderSignal): Promise<Result<SignalLeaderResult, ClientFailure>>;
}
