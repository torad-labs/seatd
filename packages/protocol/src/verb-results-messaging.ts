import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import {
  isNumber,
  isString,
  memberOrUnknown,
  type OrUnknown,
  objectOf,
  requireMember,
  requireNullable,
  requireNumber,
  requireString,
} from "./result-field-readers.ts";

/** One of a closed set, or null; the daemon always sends the field. A string outside the set reads as `"unknown"`. */
function requireNullableMember<Member extends string>(
  result: JsonObject,
  key: string,
  members: readonly Member[],
): ParseResult<OrUnknown<Member> | undefined> {
  if (result[key] === null) {
    return ok(undefined);
  }
  return requireMember(result, key, { members });
}

function requireDeliveryState(result: JsonObject): ParseResult<DeliveryState> {
  return requireMember(result, "state", { members: DELIVERY_STATES });
}

/** The part of a delivery's row that says which message it is, and from whom to whom. */
type DeliveryIdentity = Pick<
  DeliveryStatusResult,
  "messageId" | "sender" | "recipient" | "text" | "normalizedHash" | "idempotencyKey"
>;

/** The part of a delivery's row that says how far the message has got. */
type DeliveryProgress = Pick<
  DeliveryStatusResult,
  | "state"
  | "attempts"
  | "failureReason"
  | "baselineBytes"
  | "priorMatches"
  | "enqueuedAt"
  | "updatedAt"
  | "lastCheck"
  | "route"
  | "failureKind"
  | "waitsFor"
>;

function readDeliveryIdentity(result: JsonObject): ParseResult<DeliveryIdentity> {
  const messageId = requireString(result, "messageId");
  if (!messageId.ok) {
    return messageId;
  }
  const sender = requireString(result, "sender");
  if (!sender.ok) {
    return sender;
  }
  const recipient = requireString(result, "recipient");
  if (!recipient.ok) {
    return recipient;
  }
  const text = requireString(result, "text");
  if (!text.ok) {
    return text;
  }
  const normalizedHash = requireString(result, "normalizedHash");
  if (!normalizedHash.ok) {
    return normalizedHash;
  }
  const idempotencyKey = requireNullable(result, "idempotencyKey", { isValue: isString });
  if (!idempotencyKey.ok) {
    return idempotencyKey;
  }
  return ok({
    messageId: messageId.value,
    sender: sender.value,
    recipient: recipient.value,
    text: text.value,
    normalizedHash: normalizedHash.value,
    idempotencyKey: idempotencyKey.value,
  });
}

function readDeliveryProgress(result: JsonObject): ParseResult<DeliveryProgress> {
  const state = requireDeliveryState(result);
  if (!state.ok) {
    return state;
  }
  const attempts = requireNumber(result, "attempts");
  if (!attempts.ok) {
    return attempts;
  }
  const failureReason = requireNullable(result, "failureReason", { isValue: isString });
  if (!failureReason.ok) {
    return failureReason;
  }
  const baselineBytes = requireNullable(result, "baselineBytes", { isValue: isNumber });
  if (!baselineBytes.ok) {
    return baselineBytes;
  }
  const priorMatches = requireNumber(result, "priorMatches");
  if (!priorMatches.ok) {
    return priorMatches;
  }
  const enqueuedAt = requireNumber(result, "enqueuedAt");
  if (!enqueuedAt.ok) {
    return enqueuedAt;
  }
  const updatedAt = requireNumber(result, "updatedAt");
  if (!updatedAt.ok) {
    return updatedAt;
  }
  const lastCheck = requireNullableMember(result, "lastCheck", DELIVERY_CHECKS);
  if (!lastCheck.ok) {
    return lastCheck;
  }
  return ok({
    state: state.value,
    attempts: attempts.value,
    failureReason: failureReason.value,
    baselineBytes: baselineBytes.value,
    priorMatches: priorMatches.value,
    enqueuedAt: enqueuedAt.value,
    updatedAt: updatedAt.value,
    lastCheck: lastCheck.value,
    route: memberOrUnknown(result, "route", { members: DELIVERY_ROUTES }),
    failureKind: memberOrUnknown(result, "failureKind", { members: DELIVERY_FAILURE_KINDS }),
    waitsFor: memberOrUnknown(result, "waitsFor", { members: DELIVERY_WAITS }),
  });
}

/** The six states of the delivery outbox (§4.2) this build knows. The last three are terminal. */
export const DELIVERY_STATES = [
  "queued",
  "actuating",
  "actuated",
  "confirmed",
  "unverifiable",
  "failed",
] as const;

/** One of the six, or `"unknown"` for a state a newer daemon added, which no caller may take for a final one. */
export type DeliveryState = OrUnknown<(typeof DELIVERY_STATES)[number]>;

/** `state` is `queued` on accept, and the row's current state on an idempotent repeat. */
export interface SendMessageResult {
  readonly messageId: string;
  readonly state: DeliveryState;
}

/**
 * Why the daemon's last confirmation poll left a row `actuated` (docs/cli-reference.md §4.4): no transcript
 * file to read yet, a file that could not be read, a file read with no new occurrence of the message, or an
 * occurrence the outbox could not tell was free.
 */
export const DELIVERY_CHECKS = [
  "transcript-missing",
  "transcript-unreadable",
  "no-new-match",
  "claims-unreadable",
] as const;

/** One of the four, or `"unknown"` for a reason a newer daemon added. */
export type DeliveryCheck = OrUnknown<(typeof DELIVERY_CHECKS)[number]>;

/**
 * How a message reaches its seat: typed into its terminal's input, sent over its program's own message channel, or
 * handed to a pipe seat's program as a line. A pipe seat has no screen to read.
 */
export const DELIVERY_ROUTES = ["terminal", "channel", "pipe"] as const;

/**
 * One of the three, or `"unknown"`: the daemon sent null because the seat is not running, so it cannot tell a typed
 * message from a pipe seat's line, or it was built before the field. Either way nothing is known of the route.
 */
export type DeliveryRoute = OrUnknown<(typeof DELIVERY_ROUTES)[number]>;

/**
 * The failures after which the daemon knows it sent the seat nothing. The whole screen of a program with no input box
 * or composer in its profile kept its text (`screen-holds-text`), or a pipe seat's launcher asked for no input for as
 * long as the message waited (`launcher-not-asking`), or its sender or the host took it back (`withdrawn`). The others
 * are from an earlier daemon, which failed a message whose input held text (`draft-in-input`, `draft-in-composer`) or
 * was not drawn (`input-hidden`, `input-not-shown`) where a message now waits.
 */
export const DELIVERY_FAILURE_KINDS = [
  "draft-in-input",
  "draft-in-composer",
  "screen-holds-text",
  "input-hidden",
  "input-not-shown",
  "launcher-not-asking",
  "withdrawn",
] as const;

/**
 * One of these, or `"unknown"`: a row that did not fail, a failure of another kind, which may have sent
 * something, or a daemon built before the field. Only a named kind is ground for saying nothing was sent.
 */
export type DeliveryFailureKind = OrUnknown<(typeof DELIVERY_FAILURE_KINDS)[number]>;

/**
 * What a message the daemon has not sent yet waits for, with nothing typed or handed over meanwhile. It goes by itself
 * once a dialog closes (`modal-held`, or `modal-probe-failed` while the screen cannot be read), the text in the seat's
 * input goes (`draft-in-input`, `draft-in-composer`, `screen-holds-text`), the input is drawn (`input-not-shown`), the
 * seat's launcher can take it (`launcher-busy`, `launcher-not-asking`, `seat-reconnecting`), or the holder of the seat's
 * terminal can be reached (`terminal-unreachable`).
 */
export const DELIVERY_WAITS = [
  "modal-held",
  "modal-probe-failed",
  "draft-in-input",
  "draft-in-composer",
  "screen-holds-text",
  "input-not-shown",
  "launcher-busy",
  "launcher-not-asking",
  "seat-reconnecting",
  "terminal-unreachable",
] as const;

/** One of these, or `"unknown"`: the message waits only its turn, was sent or is settled, or the daemon is older. */
export type DeliveryWait = OrUnknown<(typeof DELIVERY_WAITS)[number]>;

/** One outbox row (§4.1), in the wire's camelCase. Times are the daemon's wall milliseconds. */
export interface DeliveryStatusResult {
  /** Managed receipts outside the outbox cannot arm a row watch. */
  readonly canWait?: false;
  readonly messageId: string;
  readonly sender: string;
  readonly recipient: string;
  /** The stamped text: the sender, a colon, and the caller's text with its whitespace collapsed. */
  readonly text: string;
  readonly normalizedHash: string;
  readonly idempotencyKey: string | undefined;
  readonly state: DeliveryState;
  readonly attempts: number;
  readonly failureReason: string | undefined;
  readonly baselineBytes: number | undefined;
  readonly priorMatches: number;
  readonly enqueuedAt: number;
  readonly updatedAt: number;
  /**
   * The reason the last confirmation poll recorded. Absent while the row has not been polled and once it
   * confirmed: the daemon sends it as null then.
   */
  readonly lastCheck: DeliveryCheck | undefined;
  readonly route: DeliveryRoute;
  readonly failureKind: DeliveryFailureKind;
  readonly waitsFor: DeliveryWait;
}

export function readSendMessageResult(result: JsonValue): ParseResult<SendMessageResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const messageId = requireString(shape.value, "messageId");
  if (!messageId.ok) {
    return messageId;
  }
  const state = requireDeliveryState(shape.value);
  if (!state.ok) {
    return state;
  }
  return ok({ messageId: messageId.value, state: state.value });
}

export function readDeliveryStatusResult(result: JsonValue): ParseResult<DeliveryStatusResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const identity = readDeliveryIdentity(shape.value);
  if (!identity.ok) {
    return identity;
  }
  const progress = readDeliveryProgress(shape.value);
  if (!progress.ok) {
    return progress;
  }
  return ok({
    ...identity.value,
    ...progress.value,
    ...(shape.value.canWait === false && { canWait: false as const }),
  });
}
