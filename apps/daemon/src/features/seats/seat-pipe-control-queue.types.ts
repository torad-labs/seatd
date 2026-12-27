import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  PipeControlCapabilityName,
  PipeControlCommandDraft,
  PipeControlCommandOut,
  PipeControlOutcomeIn,
} from "./seat-pipe-input.types.ts";

/*
 * Per-seat control command queue, in-flight outcome tracking, and advertised control capabilities for
 * `seat-pipe-input.service.ts`. Keeps control traffic isolated from user-turn lines while sharing the same
 * `pipeInput` poll channel.
 */

interface CapabilityRecord {
  readonly token: string;
  readonly capabilities: ReadonlySet<PipeControlCapabilityName>;
}

interface QueuedControl {
  readonly token: string;
  readonly command: PipeControlCommandOut;
  readonly resultWindowMs: number;
  stopWaiting(): void;
  isCurrent?(): boolean;
  settle(outcome: PipeControlOutcomeIn): void;
}

interface InFlightControl {
  readonly seat: SeatName;
  readonly token: string;
  readonly timer: TimerId;
  settle(outcome: PipeControlOutcomeIn): void;
}

interface EnqueueControlOptions {
  readonly token: string;
  readonly command: PipeControlCommandDraft;
  readonly takeWindowMs: number;
  readonly isPollHeld: boolean;
  readonly cancelled?: AbortSignal;
  isCurrent?(): boolean;
  onWake(): void;
}

interface PipeControlQueue {
  recordCapabilities(
    seat: SeatName,
    options: {
      readonly token: string;
      readonly capabilities: readonly PipeControlCapabilityName[] | undefined;
    },
  ): void;
  hasCapability(
    seat: SeatName,
    options: { readonly token: string; readonly capability: PipeControlCapabilityName },
  ): boolean;
  enqueue(seat: SeatName, options: EnqueueControlOptions): Promise<PipeControlOutcomeIn>;
  takeNext(seat: SeatName, token: string): PipeControlCommandOut | undefined;
  settleOutcome(
    seat: SeatName,
    options: { readonly token: string; readonly outcome: PipeControlOutcomeIn },
  ): void;
  clearSeat(seat: SeatName, token?: string): void;
}

interface QueueState {
  readonly clock: Pick<Clock, "setTimer" | "clearTimer">;
  readonly generation: string;
  readonly capabilities: Map<SeatName, CapabilityRecord>;
  readonly queued: Map<SeatName, QueuedControl[]>;
  readonly inFlight: Map<string, InFlightControl>;
  lastId: number;
}

export type { EnqueueControlOptions, PipeControlQueue, QueuedControl, QueueState };
