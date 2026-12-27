import {
  argumentsOf,
  requireStringField,
  strictOptionalBooleanField,
  strictOptionalStringField,
} from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { parseWorkId } from "./verb-done.ts";
import { parseWaitTimeout } from "./waits.ts";

export interface SendMessageArguments {
  readonly seat: string;
  readonly text: string;
  /** A repeat with the same seat and key answers with the first message rather than a second. */
  readonly idempotencyKey: string | undefined;
  /** Use the terminal for the sender's own authoritative turn instead of the configured message channel. */
  readonly delivery: "terminal" | undefined;
  /**
   * Behind `verbatim-turn`: the text is a person's own turn, delivered as it was written, its newlines kept and no
   * sender stamp before it, through the terminal (docs/cli-reference.md section 4.3).
   */
  readonly verbatim: boolean | undefined;
  /**
   * Behind `seat-done`: the opaque id of the work this message asks for. Accepted only for a running seat, and it
   * becomes that run's current work, which the seat's `done` must name to be accepted.
   */
  readonly workId?: string | undefined;
}

/** The hello lists it when `sendMessage` takes `verbatim`; a daemon without it would stamp the text. */
export const VERBATIM_TURN_CAPABILITY = "verbatim-turn";

export const DELIVERY_WAIT_CAPABILITY = "delivery-state-wait";
export const ACTIVITY_WAIT_CAPABILITY = "seat-activity-wait";

export interface DeliveryStatusArguments {
  readonly change?: { readonly afterState: string; readonly timeoutMs: number };
  readonly messageId: string;
}

export function parseSendMessage(args: JsonObject | undefined): ParseResult<SendMessageArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const text = requireStringField(present, "text");
  if (!text.ok) {
    return text;
  }
  const idempotencyKey = strictOptionalStringField(present, "idempotencyKey");
  if (!idempotencyKey.ok) {
    return idempotencyKey;
  }
  const delivery = strictOptionalStringField(present, "delivery");
  if (!delivery.ok) {
    return delivery;
  }
  if (delivery.value !== undefined && delivery.value !== "terminal") {
    return malformed("delivery must be terminal");
  }
  const verbatim = strictOptionalBooleanField(present, "verbatim");
  if (!verbatim.ok) {
    return verbatim;
  }
  const workId = parseWorkId(present);
  if (!workId.ok) {
    return workId;
  }
  return ok({
    seat: seat.value,
    text: text.value,
    idempotencyKey: idempotencyKey.value,
    delivery: delivery.value,
    verbatim: verbatim.value,
    workId: workId.value,
  });
}

export function parseDeliveryStatus(args: JsonObject | undefined): ParseResult<DeliveryStatusArguments> {
  const messageId = requireStringField(argumentsOf(args), "messageId");
  if (!messageId.ok) {
    return messageId;
  }
  const afterState = args?.afterState;
  if (afterState === undefined) {
    return ok({ messageId: messageId.value });
  }
  if (typeof afterState !== "string" || !["queued", "actuating", "actuated"].includes(afterState)) {
    return malformed("afterState must name a non-terminal delivery state");
  }
  const timeout = parseWaitTimeout(args);
  if (!timeout.ok) {
    return timeout;
  }
  return ok({ messageId: messageId.value, change: { afterState, timeoutMs: timeout.value } });
}
