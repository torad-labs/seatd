import {
  readWithdrawMessageResult,
  WITHDRAW_MESSAGE_CAPABILITY,
  WITHDRAW_MESSAGE_VERB,
  type WithdrawMessageResult,
} from "@seatd/protocol/message-withdrawal";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import { SEAT_DONE_CAPABILITY } from "@seatd/protocol/verb-done";
import type { DeliveryStatusResult, SendMessageResult } from "@seatd/protocol/verb-results-messaging";
import { readDeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";
import type { IdentifyResult } from "@seatd/protocol/verb-results-session";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { DELIVERY_WAIT_CAPABILITY, VERBATIM_TURN_CAPABILITY } from "@seatd/protocol/verbs-messaging";
import type { ClientFailure } from "./client-failure.ts";
import { unadvertisedFailure } from "./launch-capabilities.service.ts";
import type {
  SeatdClient,
  SendMessageRequest,
  SubmissionReceipt,
  SubmitRequest,
} from "./seatd-client.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import { argsOf } from "./verb-arguments.policy.ts";

type Reply<Value> = Promise<Result<Value, ClientFailure>>;
type MessagingVerbs = Pick<
  SeatdClient,
  "submit" | "sendMessage" | "deliveryStatus" | "withdrawMessage" | "status" | "identify"
>;

/** The client's messaging verbs: a message, its delivery, a seat's status and who a token is. */
export function messagingVerbsOf(connection: SeatdConnection): MessagingVerbs {
  return {
    async submit(request: SubmitRequest): Reply<SubmissionReceipt> {
      const { seat, text, queueKey } = request;
      if (queueKey === undefined) {
        return connection.sendVerb("submit", argsOf({ seat, text }));
      }
      // Choose one route before sending. A lost synchronous reply is never grounds to enqueue a second turn.
      const sent = await messagingVerbsOf(connection).sendMessage({
        seat,
        text,
        idempotencyKey: queueKey,
        verbatim: true,
      });
      if (!sent.ok) {
        return sent;
      }
      return ok({ isSubmitted: false, attempts: 0, screenHash: "0", queued: sent.value });
    },
    sendMessage(request: SendMessageRequest): Reply<SendMessageResult> {
      // A daemon that does not read `verbatim` would stamp the text and fold its lines: never sent to one.
      if (request.verbatim === true && !connection.hello.capabilities.includes(VERBATIM_TURN_CAPABILITY)) {
        return Promise.resolve({ ok: false, error: unadvertisedFailure(VERBATIM_TURN_CAPABILITY) });
      }
      // A daemon that does not read `workId` would queue the message with no work bound: never sent to one.
      if (request.workId !== undefined && !connection.hello.capabilities.includes(SEAT_DONE_CAPABILITY)) {
        return Promise.resolve({ ok: false, error: unadvertisedFailure(SEAT_DONE_CAPABILITY) });
      }
      return connection.sendVerb(
        "sendMessage",
        argsOf({
          seat: request.seat,
          text: request.text,
          idempotencyKey: request.idempotencyKey,
          delivery: request.delivery,
          verbatim: request.verbatim,
          workId: request.workId,
        }),
      );
    },
    deliveryStatus(
      messageId: string,
      change?: { afterState: string; timeoutMs: number },
    ): Reply<DeliveryStatusResult> {
      if (change && !connection.hello.capabilities.includes(DELIVERY_WAIT_CAPABILITY)) {
        return Promise.resolve({ ok: false, error: unadvertisedFailure(DELIVERY_WAIT_CAPABILITY) });
      }
      return connection.sendVerbReadBy("deliveryStatus", {
        args: argsOf({ messageId, ...change }),
        read: readDeliveryStatusResult,
      });
    },
    withdrawMessage(messageId: string): Reply<WithdrawMessageResult> {
      if (!connection.hello.capabilities.includes(WITHDRAW_MESSAGE_CAPABILITY)) {
        return Promise.resolve({ ok: false, error: unadvertisedFailure(WITHDRAW_MESSAGE_CAPABILITY) });
      }
      return connection.sendVerbReadBy(WITHDRAW_MESSAGE_VERB, {
        args: { messageId },
        read: readWithdrawMessageResult,
      });
    },
    status(seat: string): Reply<StatusResult> {
      return connection.sendVerb("status", argsOf({ seat }));
    },
    identify(token: string): Reply<IdentifyResult> {
      return connection.sendVerb("identify", { token });
    },
  };
}
