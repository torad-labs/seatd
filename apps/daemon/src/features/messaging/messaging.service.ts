import type { DeliveryStatusArguments } from "@seatd/protocol/verbs-messaging";
import type { Clock } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatInputGate } from "#kernel/seat-input-gate.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import {
  DRAFT_WAIT_WINDOW_MS,
  INPUT_WAIT_WINDOW_MS,
  MODAL_HOLD_WINDOW_MS,
  PASTE_CONFIRM_WINDOW_MS,
  stampMessage,
  WITHDRAWN,
} from "./delivery.policy.ts";
import type { DeliveryRepository, DeliveryTargetOptions } from "./delivery.repository.ts";
import type { SendFailure, SendReceipt, StoredDelivery, WaitReason } from "./delivery.types.ts";
import { waitDelivery } from "./delivery-wait.service.ts";
import type { MessageChannel } from "./message-channel.port.ts";
import { channelRoute } from "./messaging-channel.service.ts";
import { currentView, pumpConfirmation } from "./messaging-confirmation.service.ts";
import { pumpActuation, type RunningLanes } from "./messaging-lanes.service.ts";
import { type EnqueueInput, queuedRow } from "./messaging-queued-row.service.ts";
import { createClaimStore, type MessagingState, waitReasonOf } from "./messaging-state.service.ts";
import { type Baseline, isTooShortToMatch, readBaseline } from "./messaging-transcript.service.ts";
import { withdraw } from "./messaging-withdraw.service.ts";
import type { SubmitPort } from "./submit.port.ts";
import type { TranscriptPort } from "./transcript.port.ts";

function parseRecipient(raw: string): Result<SeatName, SendFailure> {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    return err({ kind: "malformed", reason: `recipient seat name is not canonical: ${raw}` });
  }
  return ok(parsed.value);
}

function resolveSender(sender: string | undefined): string {
  const candidate = sender?.trim() ?? "";
  if (candidate.length === 0) {
    return "host";
  }
  return candidate;
}

interface Placed {
  readonly kind: "created" | "existing";
  readonly delivery: StoredDelivery;
  /** The transcript file the baseline was read from; only a created row whose seat had a transcript has one. */
  readonly baselinePath?: string | undefined;
}

/** A pinned send whose key an old row holds for a worker the outbox cannot place: nothing is enqueued. */
type Enqueued = Placed | { readonly kind: "uncertain"; readonly messageId: string };

/** The row another writer already took for this message's idempotency key; undefined when it has no key or none took it. */
function existingOf(state: MessagingState, input: EnqueueInput): StoredDelivery | undefined {
  if (input.idempotencyKey === undefined) {
    return undefined;
  }
  return state.repository.findByIdempotency(input.recipient, input.idempotencyKey, input);
}

/**
 * The baseline a new row takes at the send. A message too short to match takes none, so its row stores none and
 * nothing about its seat's transcript can refuse it.
 */
function baselineAtSend(
  state: MessagingState,
  input: EnqueueInput,
  normalized: string,
): Baseline | undefined {
  if (isTooShortToMatch(state, { text: input.stamped, sender: input.sender, delivery: input.delivery })) {
    return undefined;
  }
  return readBaseline(state, { seat: input.recipient, normalized, isNative: input.delivery === "channel" });
}

/**
 * The dedup lookup, the baseline read and the insert, run inside one repository transaction
 * (docs/cli-reference.md §4.1). A key another writer took first answers with that writer's row.
 */
function enqueue(state: MessagingState, ids: IdSource, input: EnqueueInput): Enqueued {
  const existing = existingOf(state, input);
  if (existing !== undefined) {
    return { kind: "existing", delivery: existing };
  }
  if (
    input.recipientEpisode !== undefined &&
    input.idempotencyKey !== undefined &&
    input.isManaged !== true &&
    input.isNamedKey !== true
  ) {
    const old = state.repository.legacyMessageId(input.recipient, input.idempotencyKey);
    if (old !== undefined) {
      return { kind: "uncertain", messageId: old };
    }
  }

  const messageId = ids.uuid();
  // Native receipts carry the daemon-generated frame id, independent of renderer text.
  let normalized = state.transcripts.normalize(input.stamped);
  if (input.delivery === "channel") {
    normalized = messageId;
  }
  const baseline = baselineAtSend(state, input, normalized);
  // The session the message is sent to is fixed as the daemon takes it: its pinned episode's, or its recipient's.
  const session = state.submit.sessionOf?.(input.recipient, input.recipientEpisode);
  const delivery = queuedRow(input, { messageId, normalized, baseline, now: state.clock.now(), session });

  try {
    state.repository.insert(delivery);
  } catch (error) {
    const winner = existingOf(state, input);
    if (winner === undefined) {
      throw error;
    }
    return { kind: "existing", delivery: winner };
  }
  return { kind: "created", delivery, baselinePath: baseline?.path };
}

/** What the outbox keeps, pastes and matches: the person's words as written, or the stamped text (section 4.3). */
function storedTextOf(sender: string, request: SendMessageRequest): string {
  if (request.verbatim === true) {
    return request.text;
  }
  return stampMessage(sender, request.text);
}

/** A person's own turn always goes through the terminal: a channel would make it another session's message. */
function routeOf(
  state: MessagingState,
  request: SendMessageRequest & { readonly recipient: SeatName },
): "terminal" | "channel" {
  if (request.verbatim === true) {
    return "terminal";
  }
  return channelRoute(state, request);
}

/** The refusal of a pinned send whose key an old row holds for a worker the outbox cannot place. */
function uncertainKeyFailure(messageId: string): SendFailure {
  return {
    kind: "keyUncertain",
    messageId,
    reason: `message ${messageId} has this key but no recorded recipient episode; not sent again. Inspect it with delivery-status`,
  };
}

function sendMessage(
  state: MessagingState,
  ids: IdSource,
  request: SendMessageRequest,
): Result<SendReceipt, SendFailure> {
  const recipientResult = parseRecipient(request.recipient);
  if (!recipientResult.ok) {
    return err(recipientResult.error);
  }

  if (request.text.trim().length === 0) {
    return err({ kind: "malformed", reason: "text must not be empty" });
  }
  if (request.idempotencyKey !== undefined && request.idempotencyKey.trim().length === 0) {
    return err({ kind: "malformed", reason: "idempotencyKey must not be blank when supplied" });
  }

  const sender = resolveSender(request.sender);
  const enqueued = state.repository.transaction(() =>
    enqueue(state, ids, {
      recipient: recipientResult.value,
      recipientEpisode: request.recipientEpisode,
      isManaged: request.isManaged,
      isNamedKey: request.isNamedKey,
      sender,
      stamped: storedTextOf(sender, request),
      delivery: routeOf(state, { ...request, recipient: recipientResult.value }),
      idempotencyKey: request.idempotencyKey,
    }),
  );

  if (enqueued.kind === "uncertain") {
    return err(uncertainKeyFailure(enqueued.messageId));
  }
  if (enqueued.kind === "existing") {
    const view = currentView(state, enqueued.delivery);
    return ok({ messageId: view.messageId, state: view.state });
  }
  if (enqueued.baselinePath !== undefined) {
    state.baselinePaths.set(enqueued.delivery.messageId, enqueued.baselinePath);
  }
  state.wake?.(enqueued.delivery.recipient);
  return ok({ messageId: enqueued.delivery.messageId, state: "queued" });
}

function deliveryStatus(state: MessagingState, messageId: string): StoredDelivery | undefined {
  const stored = state.repository.get(messageId);
  if (stored === undefined) {
    return undefined;
  }
  return currentView(state, stored);
}

async function runCycle(state: MessagingState, running: RunningLanes, recipient?: SeatName): Promise<void> {
  const failures = [
    ...(await pumpActuation(state, { running, recipient })),
    ...pumpConfirmation(state, recipient),
  ];
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} deliveries could not advance`);
  }
}

export interface MessagingServiceDeps {
  readonly watchInput?: MessagingState["watchInput"];
  readonly pasteConfirmWindowMs?: number | undefined;
  readonly modalHoldWindowMs?: number | undefined;
  readonly inputWaitWindowMs?: number | undefined;
  readonly draftWaitWindowMs?: number | undefined;
  readonly repository: DeliveryRepository;
  readonly ids: IdSource;
  readonly clock: Clock;
  readonly logger?: Logger | undefined;
  readonly submit: SubmitPort;
  readonly channels?: MessageChannel | undefined;
  readonly transcripts: TranscriptPort;
  /**
   * The gate every writer to a seat's input takes its turn in. The daemon passes the one its submit and write
   * verbs share, so a pump paste and an operator's keystrokes never interleave in one seat. It is required: a
   * gate of the service's own would order only its own pastes, and an operator's keystrokes would land inside them.
   */
  readonly seatInput: SeatInputGate;
  /**
   * How many distinct transcript claim keys the claim cache holds before it drops the one used longest ago. The
   * root passes `DEFAULT_MAX_CLAIM_KEYS`; a test passes a small bound so a flood past it stays small work.
   */
  readonly maxClaimKeys: number;
}

export interface SendMessageRequest extends DeliveryTargetOptions {
  readonly recipient: string;
  readonly text: string;
  readonly delivery?: "terminal";
  readonly idempotencyKey?: string;
  readonly sender?: string;
  /**
   * The text is a person's own turn: kept as it was written, newlines and all, with no sender stamp, and typed
   * through the terminal whatever channel the seat has (docs/cli-reference.md section 4.3).
   */
  readonly verbatim?: true;
}

export interface MessagingService {
  /**
   * Validates, stamps, de-duplicates by idempotency key, and durably enqueues. Never claims delivered. A key
   * already taken answers the existing row's state as `deliveryStatus` would. A pinned retry of a pre-upgrade key is refused
   * with the old message id because the original episode was not recorded.
   */
  sendMessage(request: SendMessageRequest): Result<SendReceipt, SendFailure>;
  /** Drives one pump cycle: queued -> actuating -> actuated/confirmed/unverifiable/failed, then actuated -> confirmed/unverifiable. */
  pump(recipient?: SeatName): Promise<void>;
  onWork(wake: (seat: SeatName) => void): () => void;
  /**
   * One delivery as the outbox keeps it. An actuated row whose 180 s window has ended gets its last transcript
   * look first, and the answer is what the outbox then keeps: confirmed, unverifiable, or still actuated with
   * its `lastCheck` when the outbox could not say which occurrences are taken or could not write the look.
   */
  deliveryStatus(messageId: string): StoredDelivery | undefined;
  waitDelivery(args: DeliveryStatusArguments, signal: AbortSignal): Promise<StoredDelivery | undefined>;
  /**
   * Takes back a message nothing was sent of, for its sender or for the host: it fails as `withdrawn`. False for one
   * that is being typed or handed over, was sent, settled some other way, or is not in the outbox.
   */
  withdraw(messageId: string, by: keyof typeof WITHDRAWN): boolean;
  /** What a row that was not sent yet waits for; undefined for one that waits its turn, was sent or is settled. */
  waitReasonOf(row: StoredDelivery): WaitReason | undefined;
}

export function createMessagingService(deps: MessagingServiceDeps): MessagingService {
  const { repository, ids, clock, submit, transcripts, seatInput, maxClaimKeys } = deps;
  const state: MessagingState = {
    wake: undefined,
    blocked: new Map(),
    watchInput: deps.watchInput,
    pasteConfirmWindowMs: deps.pasteConfirmWindowMs ?? PASTE_CONFIRM_WINDOW_MS,
    modalHoldWindowMs: deps.modalHoldWindowMs ?? MODAL_HOLD_WINDOW_MS,
    inputWaitWindowMs: deps.inputWaitWindowMs ?? INPUT_WAIT_WINDOW_MS,
    draftWaitWindowMs: deps.draftWaitWindowMs ?? DRAFT_WAIT_WINDOW_MS,
    repository,
    clock,
    logger: deps.logger,
    submit,
    channels: deps.channels,
    transcripts,
    seatInput,
    claims: createClaimStore(repository, maxClaimKeys),
    baselinePaths: new Map<string, string>(),
    waits: new Map(),
  };
  // Concurrent pumps may drive different lanes, never the same one.
  const running: RunningLanes = new Map();

  return {
    sendMessage: (request: SendMessageRequest): Result<SendReceipt, SendFailure> =>
      sendMessage(state, ids, request),
    pump: (recipient?: SeatName): Promise<void> => runCycle(state, running, recipient),
    onWork: (wake: (seat: SeatName) => void): (() => void) => {
      state.wake = wake;
      return (): void => {
        state.wake = undefined;
        for (const unsubscribe of state.blocked.values()) {
          unsubscribe();
        }
        state.blocked.clear();
      };
    },
    waitDelivery: (args: DeliveryStatusArguments, signal: AbortSignal): Promise<StoredDelivery | undefined> =>
      waitDelivery(state, args, { connectionLost: signal }),
    deliveryStatus: (messageId: string): StoredDelivery | undefined => deliveryStatus(state, messageId),
    withdraw: (messageId: string, by: keyof typeof WITHDRAWN): boolean =>
      withdraw(state, messageId, WITHDRAWN[by]),
    waitReasonOf: (row: StoredDelivery): WaitReason | undefined => waitReasonOf(state, row),
  };
}
