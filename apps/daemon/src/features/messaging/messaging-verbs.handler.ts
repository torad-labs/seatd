import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ParseResult, WireFailure } from "@seatd/protocol/protocol-result";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { DeliveryStatusArguments, SendMessageArguments } from "@seatd/protocol/verbs-messaging";
import { invalidSeatNameFailure, seatUnknownFailure } from "@seatd/protocol/wire-refusals";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { jsonStringBytes } from "#kernel/json-string-bytes.ts";
import type { Principal } from "#kernel/principal.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import {
  handlerOf,
  type VerbContext,
  type VerbHandler,
  type WaitingVerbContext,
  type WaitingVerbHandler,
  waitingHandlerOf,
} from "#kernel/verb-handler.ts";
import { failureKindOf, stampMessage } from "./delivery.policy.ts";
import type { SendFailure, StoredDelivery, WorkBoundSend } from "./delivery.types.ts";
import type { MessagingService, SendMessageRequest } from "./messaging.service.ts";
import { isCurrentRecipient } from "./messaging-state.service.ts";

type MessagingContext = VerbContext<MessagingVerbPorts>;
type ManagedMessage =
  | {
      caller: Principal;
      recipient: SeatName;
      args: SendMessageArguments;
      rawRefusal(): WireFailure | undefined;
    }
  | { caller: Principal; messageId: string };

/**
 * The most a `sendMessage` text may take once stamped with its sender (docs/cli-reference.md §4.3),
 * 64 KiB. The outbox row carries the stamped text twice, as `text` and as `normalizedHash`, so a
 * `deliveryStatus` reply stays near 128 KiB at most and always fits a frame.
 */
const MAX_STAMPED_MESSAGE_BYTES = 65_536;

/** The most an idempotency key may take, 1 KiB: `deliveryStatus` answers it beside the text. */
const MAX_IDEMPOTENCY_KEY_BYTES = 1024;

/**
 * A `sendMessage` whose stamped text would take more than the outbox answers in one
 * `deliveryStatus` reply. The port's text.
 */
function messageTooLargeFailure(byteLength: number, maxByteLength: number): WireFailure {
  return {
    code: "MALFORMED",
    reason: `message too large: the stamped text takes ${byteLength} bytes, at most ${maxByteLength} fit`,
  };
}

/** A `sendMessage` idempotency key longer than `deliveryStatus` answers beside its text. The port's text. */
function idempotencyKeyTooLargeFailure(byteLength: number, maxByteLength: number): WireFailure {
  return {
    code: "MALFORMED",
    reason: `idempotencyKey too large: it takes ${byteLength} bytes, at most ${maxByteLength} fit`,
  };
}

/**
 * The sender a message is stamped with, taken from the authenticated principal and from nothing the
 * frame carries (§4.3): a caller cannot name itself. The host stamps `host`, and a role its bare
 * name (docs/architecture.md section 2.2). A seat stamps itself. An attach principal is a person at a terminal, not an author, so it
 * has no sender and the verb is refused; authorization already keeps it out, and this holds the line
 * if a looser authorizer ever lets it through.
 */
function senderOf(context: MessagingContext): string | undefined {
  const { principal } = context;
  switch (principal.kind) {
    case "host":
      return principal.kind;
    case "role":
      return principal.role;
    case "seat":
      // A seat renamed while it runs signs with the name it is called by (docs/architecture.md section 5).
      return context.features.seats.nameOf(principal.seat);
    case "attach":
      return undefined;
    default: {
      const unreachable: never = principal;
      throw new Error(`Unknown principal kind: ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * A message the outbox could not answer in one `deliveryStatus` reply, refused before messaging
 * sees it. The row carries the stamped text twice and the key once, so the stamped text is held to
 * `MAX_STAMPED_MESSAGE_BYTES` and the key to `MAX_IDEMPOTENCY_KEY_BYTES`, each as the wire carries
 * it, and every row then reads back in one frame.
 */
function sizeRefusalOf(
  sender: string,
  message: {
    readonly text: string;
    readonly idempotencyKey: string | undefined;
    readonly verbatim: boolean | undefined;
  },
): WireFailure | undefined {
  let stored = stampMessage(sender, message.text);
  if (message.verbatim === true) {
    stored = message.text;
  }
  const stampedBytes = jsonStringBytes(stored);
  if (stampedBytes > MAX_STAMPED_MESSAGE_BYTES) {
    return messageTooLargeFailure(stampedBytes, MAX_STAMPED_MESSAGE_BYTES);
  }
  if (message.idempotencyKey === undefined) {
    return undefined;
  }
  const keyBytes = jsonStringBytes(message.idempotencyKey);
  if (keyBytes > MAX_IDEMPOTENCY_KEY_BYTES) {
    return idempotencyKeyTooLargeFailure(keyBytes, MAX_IDEMPOTENCY_KEY_BYTES);
  }
  return undefined;
}

function sendRequestOf(
  args: SendMessageArguments,
  sender: string,
  recipient: SeatName,
): SendMessageRequest & WorkBoundSend {
  let request: SendMessageRequest & WorkBoundSend = {
    recipient,
    recipientEpisode: parseSeatId(args.seat),
    text: args.text,
    sender,
  };
  if (args.idempotencyKey !== undefined) {
    request = { ...request, idempotencyKey: args.idempotencyKey };
  }
  if (args.delivery !== undefined) {
    request = { ...request, delivery: args.delivery };
  }
  if (args.verbatim === true) {
    request = { ...request, verbatim: true };
  }
  if (args.workId !== undefined) {
    request = { ...request, workId: args.workId };
  }
  return request;
}

/**
 * How the row reaches its seat: over the program's channel, as a line to a pipe seat's program, or typed. The row
 * records only the channel. Which of the other two it is is read from the seat as it runs now, so a seat that is not
 * running gets no answer: null, and a caller then says nothing of how the message travelled.
 */
function routeOf(
  row: StoredDelivery,
  seats: MessagingVerbPorts["seats"],
): "channel" | "pipe" | "terminal" | null {
  if (row.delivery === "channel") {
    return "channel";
  }
  if (!(seats.isAlive(row.recipient) && isCurrentRecipient(seats, row))) {
    return null;
  }
  if (seats.isPipeSeat(row.recipient)) {
    return "pipe";
  }
  return "terminal";
}

/**
 * One outbox row as JSON (§4.1): the columns by their wire names, an unset column as `null`, then the facts a
 * caller needs to say what the row means without reading the reason's words.
 */
function deliveryRowOf(
  row: StoredDelivery,
  { seats, messaging }: Pick<MessagingVerbPorts, "seats" | "messaging">,
): JsonObject {
  return {
    messageId: row.messageId,
    sender: row.sender,
    recipient: row.recipient,
    text: row.text,
    normalizedHash: row.normalizedHash,
    idempotencyKey: row.idempotencyKey ?? null,
    state: row.state,
    attempts: row.attempts,
    failureReason: row.failureReason ?? null,
    baselineBytes: row.baselineBytes ?? null,
    priorMatches: row.priorMatches,
    enqueuedAt: row.enqueuedAt,
    updatedAt: row.updatedAt,
    // Why the last confirmation poll left the row actuated (§4.4); null when it recorded none.
    lastCheck: row.lastCheck ?? null,
    route: routeOf(row, seats),
    failureKind: row.failureKind ?? failureKindOf(row.failureReason),
    // What a row not sent yet waits for; null for one that waits its turn, was sent or is settled.
    waitsFor: messaging.waitReasonOf(row) ?? null,
  };
}

function managedReply(reply: ParseResult<JsonObject>): VerbReply {
  if (!reply.ok) {
    return { kind: "refused", failure: reply.error };
  }
  return { kind: "reply", result: reply.value };
}

function runSendMessage(context: MessagingContext, args: SendMessageArguments): Promise<VerbReply> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  const sender = senderOf(context);
  if (sender === undefined) {
    return Promise.resolve({
      kind: "refused",
      failure: {
        code: "PRINCIPAL_DENIED",
        reason: "attach: principal is seat-scoped interactive — sendMessage is outside its verb set",
      },
    });
  }
  const recipient = features.seats.seatOf(seat.value);
  if (!features.knownSeats.isKnown(recipient)) {
    return Promise.resolve({ kind: "refused", failure: seatUnknownFailure(args.seat) });
  }
  const tooLarge = sizeRefusalOf(sender, args);
  if (tooLarge !== undefined) {
    return Promise.resolve({ kind: "refused", failure: tooLarge });
  }
  const managed = features.managedMessage?.({
    caller: context.principal,
    recipient,
    args,
    // The managed receiver takes the exact text, not the whitespace-collapsed stamp.
    rawRefusal: () => sizeRefusalOf(sender, { ...args, verbatim: true }),
  });
  if (managed !== undefined) {
    return managed.then(managedReply);
  }
  const sent = features.messaging.sendMessage(sendRequestOf(args, sender, recipient));
  if (!sent.ok) {
    return Promise.resolve({ kind: "refused", failure: sendFailureOf(sent.error) });
  }
  return Promise.resolve({
    kind: "reply",
    result: { messageId: sent.value.messageId, state: sent.value.state },
  });
}

async function runDeliveryStatus(
  context: WaitingVerbContext<MessagingVerbPorts>,
  args: DeliveryStatusArguments,
): Promise<VerbReply> {
  const { messaging } = context.features;
  let row: StoredDelivery | undefined;
  if (args.change) {
    row = await messaging.waitDelivery(args, context.connectionLost);
  } else {
    row = messaging.deliveryStatus(args.messageId);
  }
  if (row === undefined) {
    const managed = context.features.managedMessage?.({
      caller: context.principal,
      messageId: args.messageId,
    });
    if (managed !== undefined) {
      return managed.then(managedReply);
    }
    return Promise.resolve({ kind: "refused", failure: unknownMessageFailure() });
  }
  return Promise.resolve({ kind: "reply", result: deliveryRowOf(row, context.features) });
}

export { type ManagedMessage, sizeRefusalOf };

export function sendFailureOf(failure: SendFailure): WireFailure {
  if (failure.kind === "keyUncertain" || failure.kind === "refused") {
    return { code: "BACKEND_DENIED", reason: failure.reason };
  }
  return { code: "MALFORMED", reason: failure.reason };
}

/** `deliveryStatus` for an id the outbox never issued (docs/cli-reference.md §3.4). */
export function unknownMessageFailure(): WireFailure {
  return { code: "BACKEND_DENIED", reason: "unknown message id" };
}

/**
 * The messaging block: a message enqueued for a seat and its outbox row read back (docs/cli-reference.md
 * §4). It needs the outbox's enqueue and row read, and whether the daemon knows the recipient.
 */
export interface MessagingVerbPorts {
  managedMessage?(input: ManagedMessage): Promise<ParseResult<JsonObject>> | undefined;
  readonly messaging: Pick<
    MessagingService,
    "sendMessage" | "deliveryStatus" | "waitDelivery" | "waitReasonOf"
  >;
  readonly knownSeats: { isKnown(seat: SeatName): boolean };
  readonly seats: {
    seatOf(name: SeatName): SeatName;
    liveRun(seat: SeatName): EpisodeId | undefined;
    nameOf(seat: SeatName): SeatName;
    isPipeSeat(seat: SeatName): boolean;
    isAlive(seat: SeatName): boolean;
  };
}

/** The messaging block's verbs, keyed by the protocol table's names. */
export interface MessagingVerbs {
  readonly sendMessage: VerbHandler<SendMessageArguments, VerbReply>;
  readonly deliveryStatus: WaitingVerbHandler<DeliveryStatusArguments, VerbReply>;
}

export function messagingVerbs(features: MessagingVerbPorts): MessagingVerbs {
  return {
    sendMessage: handlerOf(features, { run: runSendMessage }),
    deliveryStatus: waitingHandlerOf(features, { run: runDeliveryStatus }),
  };
}
