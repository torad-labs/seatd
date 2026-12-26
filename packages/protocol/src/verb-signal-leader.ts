import { argumentsOf, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { type OrUnknown, objectOf, requireMember, requireString } from "./result-field-readers.ts";
import type { VerbShape as SignalLeaderVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly signalLeader: SignalLeaderVerbShape<SignalLeaderArguments, SignalLeaderResult>;
  }
}

const CAPABILITY_PLACE = 52;

/**
 * What became of the signal: `sent`, the system took it; `gone`, the seat's leader had already ended; `refused`, the
 * system would not deliver it; `unknown`, seatd could not confirm which process is the seat's leader now. Nothing was
 * sent in any answer but `sent`.
 */
const LEADER_DELIVERIES = ["sent", "gone", "refused", "unknown"] as const;

/** Offered when the daemon serves `signalLeader`. */
export const SIGNAL_LEADER_CAPABILITY = "signal-leader";

/**
 * The signals `signalLeader` sends, by name and never by number. The ones a program answers with a clean end or its
 * own handler (`SIGTERM`, `SIGINT`, `SIGHUP`, `SIGUSR1`, `SIGUSR2`) and the one it cannot (`SIGKILL`). Left out:
 * `SIGSTOP`, `SIGTSTP` and `SIGCONT`, which freeze a seat in a state nothing in seatd tracks, so it would look hung;
 * `SIGQUIT`, which leaves a core file; `SIGWINCH`, which `resize` sends with the size it means. The older `signal`
 * verb keeps its own, longer set.
 */
export const LEADER_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP", "SIGUSR1", "SIGUSR2", "SIGKILL"] as const;

export type LeaderSignal = (typeof LEADER_SIGNALS)[number];

export type LeaderDelivery = (typeof LEADER_DELIVERIES)[number];

export interface SignalLeaderArguments {
  readonly seat: string;
  readonly signal: LeaderSignal;
}

export interface SignalLeaderResult {
  readonly seat: string;
  readonly signal: string;
  /** A newer daemon's answer is read as unknown, so a caller never takes it for a delivery. */
  readonly delivery: OrUnknown<LeaderDelivery>;
}

export function isLeaderSignal(value: unknown): value is LeaderSignal {
  const offered: readonly unknown[] = LEADER_SIGNALS;
  return offered.includes(value);
}

export function parseSignalLeader(args: JsonObject | undefined): ParseResult<SignalLeaderArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const { signal } = present;
  if (!isLeaderSignal(signal)) {
    return malformed(`signalLeader signal must be one of ${LEADER_SIGNALS.join(", ")}`);
  }
  return ok({ seat: seat.value, signal });
}

export function readSignalLeaderResult(result: JsonValue): ParseResult<SignalLeaderResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const signal = requireString(shape.value, "signal");
  if (!signal.ok) {
    return signal;
  }
  const delivery = requireMember(shape.value, "delivery", { members: LEADER_DELIVERIES });
  if (!delivery.ok) {
    return delivery;
  }
  return ok({ seat: seat.value, signal: signal.value, delivery: delivery.value });
}

/**
 * Sends one signal to a seat's leader process, as `kill -SIGNAL <pid>` would. Immediately before signalling, seatd
 * checks that the process is still the one it recorded as the seat's leader, by its start time as well as its number, so a
 * process that took the number after the leader ended is not signalled; a gap of microseconds remains between that
 * check and the signal. Only the leader: its children are not signalled. The host, a role and a seat may call it; an attach
 * principal may not.
 */
export const SIGNAL_LEADER_VERB: VerbSpec<SignalLeaderArguments, SignalLeaderResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "exclusive",
    targetRelations: ["owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: SIGNAL_LEADER_CAPABILITY,
  addedCapabilities: [{ capability: SIGNAL_LEADER_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseSignalLeader,
  readResult: readSignalLeaderResult,
};
