import type { JsonObject } from "@seatd/protocol/json-value.types";
import { WITHDRAW_MESSAGE_CAPABILITY, WITHDRAW_MESSAGE_VERB } from "@seatd/protocol/message-withdrawal";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { MAX_WAIT_MS } from "@seatd/protocol/waits";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { FeatureServices } from "#server/feature-ports.port.ts";
import type { ExtensionCall, ExtensionWaits, VerbExtension } from "#server/verb-extension.port.ts";

/*
 * Who may take a message back, and until when (`@seatd/protocol/message-withdrawal`). One being typed or handed over is
 * waited for: that turn ends by itself, and it may come back with nothing sent, as when a pipe seat's launcher hands it
 * back.
 */

interface WithdrawalDeps {
  readonly features: Pick<FeatureServices, "managedMessage"> & {
    readonly messaging: Pick<FeatureServices["messaging"], "deliveryStatus" | "waitDelivery" | "withdraw">;
    readonly seats: Pick<FeatureServices["seats"], "seatOf">;
  };
  /** What the outbox answers for an id it never issued. */
  unknownMessage(): WireFailure;
}

type Reply = Result<JsonObject, WireFailure>;
/** Whose request takes the message back. */
type Withdrawer = Parameters<WithdrawalDeps["features"]["messaging"]["withdraw"]>[1];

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
      return `message ${row.messageId} is still being typed or handed over, so it cannot be taken back yet; ${verdict} says what becomes of it, and one that goes back to waiting can be withdrawn then`;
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

/** Takes the message back, once a turn it has at its seat is over; `ended` is when its caller stops waiting for that. */
async function takenBack(
  deps: WithdrawalDeps,
  messageId: string,
  options: { readonly by: Withdrawer; readonly ended: AbortSignal },
): Promise<Reply> {
  const { messaging } = deps.features;
  if (messaging.withdraw(messageId, options.by)) {
    return ok({ messageId, withdrawn: true });
  }
  const row = messaging.deliveryStatus(messageId);
  if (row === undefined) {
    return err(deps.unknownMessage());
  }
  if (row.state === "actuating" && !options.ended.aborted) {
    const change = { afterState: row.state, timeoutMs: MAX_WAIT_MS };
    const next = await messaging.waitDelivery({ messageId, change }, options.ended);
    if (next !== undefined) {
      return await takenBack(deps, messageId, options);
    }
  }
  return err({ code: "BACKEND_DENIED", reason: tooLate(row) });
}

async function withdrawal(
  deps: WithdrawalDeps,
  asked: { readonly caller: Principal; readonly messageId: string },
  waits: Pick<ExtensionWaits, "ended">,
): Promise<Reply> {
  const { caller, messageId } = asked;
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
  let by: Withdrawer = "sender";
  if (caller.kind === "host" && row.sender !== "host") {
    by = "host";
  }
  const over = new AbortController();
  const stopWaiting = (): void => over.abort();
  void waits.ended().then(stopWaiting, stopWaiting);
  return await takenBack(deps, messageId, { by, ended: over.signal });
}

function createMessageWithdrawal(deps: WithdrawalDeps): VerbExtension {
  return {
    capabilities: [WITHDRAW_MESSAGE_CAPABILITY],
    verbs: new Map([
      [
        WITHDRAW_MESSAGE_VERB,
        {
          access: {
            callers: "everyone",
            attach: "never",
            mode: "shared-service",
            targetRelations: ["self", "owned-child", "granted"],
          },
          targetOf: () => undefined,
          parse(args: JsonObject | undefined): Result<ExtensionCall, string> {
            const messageId = args?.messageId;
            if (typeof messageId !== "string") {
              return err("withdrawMessage requires a messageId string");
            }
            return ok({
              wait: (caller: Principal, waits: ExtensionWaits): Promise<Reply> =>
                withdrawal(deps, { caller, messageId }, waits),
            });
          },
        },
      ],
    ]),
  };
}

export { createMessageWithdrawal };
