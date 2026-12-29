import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { SeatInputGate } from "#kernel/seat-input-gate.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { DeliveryRepository } from "./delivery.repository.ts";
import type { StoredDelivery, WaitReason } from "./delivery.types.ts";
import type { MessageChannel } from "./message-channel.port.ts";
import type { SubmitPort } from "./submit.port.ts";
import type { TranscriptPort } from "./transcript.port.ts";

/** A re-registered pipe can have a new episode. Only seats can prove its continuity with the original id. */
function isCurrentRecipient(
  seats: Pick<SubmitPort, "liveRun" | "isPipeSeat" | "seatOf">,
  row: StoredDelivery,
): boolean {
  const { recipient, recipientEpisode } = row;
  if (recipientEpisode === undefined) {
    return true;
  }
  const current = seats.liveRun?.(recipient);
  if (current === recipientEpisode) {
    return true;
  }
  if (current === undefined || seats.isPipeSeat?.(recipient) !== true) {
    return false;
  }
  const address = parseSeatName(formatSeatId(recipientEpisode));
  return address.ok && address.value !== recipient && seats.seatOf?.(address.value) === recipient;
}

interface Wait {
  readonly reason: WaitReason;
  readonly since: number;
}

/** Notes that the row waits for `reason`, and answers how long it has waited for that alone. */
function waitFor(
  state: Pick<MessagingState, "clock" | "waits">,
  row: StoredDelivery,
  reason: WaitReason,
): number {
  const now = state.clock.now();
  const standing = state.waits.get(row.messageId);
  if (standing?.reason === reason) {
    return now - standing.since;
  }
  state.waits.set(row.messageId, { reason, since: now });
  return 0;
}

/** Status can arrive before the first delivery cycle, or while a seat input lock is held.
 * Inspect a silent launcher without advancing any timers or changing who may receive the row. */
function pendingLauncher(state: MessagingState, row: StoredDelivery): WaitReason | undefined {
  const { submit, repository } = state;
  if (row.state !== "queued" || row.delivery === "channel" || row.recipientSession === undefined) {
    return undefined;
  }
  if (submit.isPipeSeat?.(row.recipient) !== true || !isCurrentRecipient(submit, row)) {
    return undefined;
  }
  if (submit.sessionOf?.(row.recipient, row.recipientEpisode) !== row.recipientSession) {
    return undefined;
  }
  const reason = submit.launcherWait?.(row.recipient, row.recipientSession)?.wait;
  if (reason === undefined) {
    return undefined;
  }
  const sameLane = (other: StoredDelivery): boolean =>
    other.recipient === row.recipient && other.delivery !== "channel";
  const first = repository.listByState("queued").find(sameLane);
  if (first?.messageId !== row.messageId || repository.listByState("actuating").some(sameLane)) {
    return undefined;
  }
  return reason;
}

/** What a row that was not sent yet waits for; undefined for one that waits its turn, was sent or is settled. */
function waitReasonOf(state: MessagingState, row: StoredDelivery): WaitReason | undefined {
  if (row.state !== "queued" && row.state !== "actuating") {
    return undefined;
  }
  return state.waits.get(row.messageId)?.reason ?? row.holdReason ?? pendingLauncher(state, row);
}

/** The text of one transcript the claim cache answers for: the file and the normalized message in it. */
interface ClaimKey {
  readonly path: string;
  readonly normalized: string;
}

export interface ClaimStore {
  /** The ordinals already taken on this text in this file. */
  takenOrdinals(transcript: ClaimKey): Set<number>;
}

/** Calls `ready` whenever the seat may be able to take input again, until the call it gives back is made. */
export type InputWatch = (seat: SeatName, ready: () => void) => () => void;

/**
 * What every part of the messaging service works on: the ports it was given, the claim cache, and the one
 * piece of memory it keeps. The parts are functions of this state, so each can be read and tested alone.
 */
export interface MessagingState {
  wake: ((seat: SeatName) => void) | undefined;
  readonly blocked: Map<string, () => void>;
  readonly observations: Map<SeatName, { timer: TimerId; at: number; ids: Set<string> }>;
  readonly watchInput: InputWatch;
  readonly pasteConfirmWindowMs: number;
  readonly modalHoldWindowMs: number;
  readonly inputWaitWindowMs: number;
  readonly draftWaitWindowMs: number;
  readonly repository: DeliveryRepository;
  readonly clock: Clock;
  readonly logger?: Logger | undefined;
  readonly submit: SubmitPort;
  readonly channels: MessageChannel | undefined;
  readonly transcripts: TranscriptPort;
  /** The gate every writer to a seat's input takes its turn in. */
  readonly seatInput: SeatInputGate;
  readonly claims: ClaimStore;
  /**
   * The transcript file each unfinished row's baseline was read from. Memory only: the outbox keeps the
   * baseline's size and match count, so a row that outlives a restart falls back to the size (see priorMatches).
   */
  readonly baselinePaths: Map<string, string>;
  /**
   * What each row that could not be sent yet waits for, and since when. Memory only: a restarted daemon's first look
   * finds it again, and nothing was typed while the row waited.
   */
  readonly waits: Map<string, Wait>;
}

/**
 * The transcript occurrences confirmed rows have already taken (docs/cli-reference.md: one claim per
 * outbox row, ever). The claims live on the confirmed rows themselves, so a restart loses nothing: the first
 * time this run needs a key it reads that key's taken ordinals from the outbox. The map is only a cache of
 * those reads, holding at most `maxClaimKeys` keys. A full cache drops the key used longest ago, and a key
 * that is needed again is simply read again, so a daemon that runs for days never stops confirming.
 */
export function createClaimStore(repository: DeliveryRepository, maxClaimKeys: number): ClaimStore {
  const takenByKey = new Map<string, Set<number>>();

  function takenOrdinals(transcript: ClaimKey): Set<number> {
    const key = `${transcript.path}::${transcript.normalized}`;
    const known = takenByKey.get(key);
    if (known !== undefined) {
      // Re-inserted last, so the first key in the map is always the one used longest ago.
      takenByKey.delete(key);
      takenByKey.set(key, known);
      return known;
    }
    if (takenByKey.size >= maxClaimKeys) {
      const leastRecent = takenByKey.keys().next();
      if (leastRecent.done !== true) {
        takenByKey.delete(leastRecent.value);
      }
    }
    const taken = new Set(repository.claimedOrdinals(transcript.path, transcript.normalized));
    takenByKey.set(key, taken);
    return taken;
  }

  return { takenOrdinals };
}

export { isCurrentRecipient, waitFor, waitReasonOf };
