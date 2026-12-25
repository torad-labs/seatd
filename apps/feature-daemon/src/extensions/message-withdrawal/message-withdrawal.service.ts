import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { FeatureServices } from "#server/feature-ports.port.ts";
import type { ExtensionCall, VerbExtension } from "#server/verb-extension.port.ts";

/*
 * `withdrawMessage {messageId}`: its sender, or the host, takes back a `sendMessage` nothing was sent of yet. A daemon
 * without it answers the verb as an unknown one, and a client reads the capability before it asks.
 */

const WITHDRAW_MESSAGE_CAPABILITY = "message-withdrawal-v1";
const WITHDRAW_MESSAGE_VERB = "withdrawMessage";

interface WithdrawalDeps {
  readonly features: Pick<FeatureServices, "managedMessage"> & {
    readonly messaging: Pick<FeatureServices["messaging"], "deliveryStatus" | "withdraw">;
    readonly seats: Pick<FeatureServices["seats"], "seatOf">;
  };
  /** What the outbox answers for an id it never issued. */
  unknownMessage(): WireFailure;
}

type Reply = Result<JsonObject, WireFailure>;

/** Whether the row was sent by the caller, by the name its daemon stamped it with. */
function isSender(deps: WithdrawalDeps, caller: Principal, row: StoredDelivery): boolean {
  if (caller.kind === "role") {
    return row.sender === caller.role;
  }
  const name = parseSeatName(row.sender);
  return caller.kind === "seat" && name.ok && deps.features.seats.seatOf(name.value) === caller.seat;
}

/** Why a message whose turn has begun or is over stays as it is. */
function tooLate(row: StoredDelivery): string {
  const verdict = `seatd delivery-status ${row.messageId}`;
  switch (row.state) {
    case "actuating":
      return `message ${row.messageId} is being typed or handed over right now, so it cannot be taken back; ${verdict} says what becomes of it, and one that goes back to waiting can be withdrawn then`;
    case "failed":
      return `message ${row.messageId} has failed already (${row.failureReason ?? "no reason was recorded"}), so there is nothing to take back`;
    default:
      return `message ${row.messageId} was sent already, so it cannot be taken back; ${verdict} says what became of it, and seatd interrupt ${row.recipient} stops what the seat is doing`;
  }
}

/** The answer for an id the outbox does not hold: a managed session's message went to its launcher as it was sent. */
async function notInOutbox(deps: WithdrawalDeps, caller: Principal, messageId: string): Promise<Reply> {
  const managed = await deps.features.managedMessage?.({ caller, messageId });
  if (managed === undefined) {
    return err(deps.unknownMessage());
  }
  if (!managed.ok) {
    return managed;
  }
  return err({
    code: "BACKEND_DENIED",
    reason: `message ${messageId} went to its managed session as it was sent, so it cannot be taken back; seatd delivery-status ${messageId} says what became of it`,
  });
}

async function withdrawal(deps: WithdrawalDeps, caller: Principal, messageId: string): Promise<Reply> {
  const { messaging } = deps.features;
  const row = messaging.deliveryStatus(messageId);
  if (row === undefined) {
    return await notInOutbox(deps, caller, messageId);
  }
  if (caller.kind !== "host" && !isSender(deps, caller, row)) {
    return err({
      code: "PRINCIPAL_DENIED",
      reason: `message ${messageId} was sent by ${row.sender}: only its sender and the host can withdraw it`,
    });
  }
  let by: Parameters<typeof messaging.withdraw>[1] = "sender";
  if (caller.kind === "host" && row.sender !== "host") {
    by = "host";
  }
  if (!messaging.withdraw(row, by)) {
    return err({ code: "BACKEND_DENIED", reason: tooLate(row) });
  }
  return ok({ messageId, withdrawn: true });
}

function createMessageWithdrawal(deps: WithdrawalDeps): VerbExtension {
  return {
    capabilities: [WITHDRAW_MESSAGE_CAPABILITY],
    verbs: new Map([
      [
        WITHDRAW_MESSAGE_VERB,
        {
          access: { callers: "everyone", attach: "never" },
          targetOf: () => undefined,
          parse(args: JsonObject | undefined): Result<ExtensionCall, string> {
            const messageId = args?.messageId;
            if (typeof messageId !== "string") {
              return err("withdrawMessage requires a messageId string");
            }
            return ok({ wait: (caller: Principal): Promise<Reply> => withdrawal(deps, caller, messageId) });
          },
        },
      ],
    ]),
  };
}

export { createMessageWithdrawal, WITHDRAW_MESSAGE_CAPABILITY, WITHDRAW_MESSAGE_VERB };
