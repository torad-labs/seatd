import type { SendMessageRequest } from "@seatd/client/seatd-client";
import type { DeliveryStatusResult, SendMessageResult } from "@seatd/protocol/verb-results-messaging";
import { DELIVERY_WAIT_CAPABILITY } from "@seatd/protocol/verbs-messaging";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import {
  MS_PER_SECOND,
  WAIT_DEADLINE_MS,
  type WaitOutcome,
  waitForVerdict,
} from "../cli/delivery-wait.service.ts";
import { type CliFailure, EXIT_CODE, failureOf, usageFailure } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportOutcome, reportSuccess, viewOf } from "../cli/report.service.ts";
import { type Spinner, startSpinner } from "../cli/spinner.service.ts";
import { deliveryRowWire, sendMessageWire } from "../cli/wire-json.policy.ts";
import { deliveryMeaning } from "../views/delivery-meaning.policy.ts";
import { deliveryBlock } from "../views/delivery-view.policy.ts";
import { deliveredBlock, queuedBlock, withdrawnBlock } from "../views/message-view.policy.ts";

/** The message's text, or why the command cannot send it. */
type MessageTextOutcome = { readonly text: string } | { readonly failure: CliFailure };

/**
 * The daemon refuses a blank message too, as MALFORMED and exit 4. Said here, the same blank text is a bad
 * invocation, exit 2, whichever way it was given, and costs no round trip.
 */
function nonBlankText(text: string): MessageTextOutcome {
  if (text.trim() === "") {
    return { failure: usageFailure("the message is empty") };
  }
  return { text };
}

/** The message's text: the words on the line, or standard input read to its end. */
async function messageTextOf(
  command: CommandOf<"sendMessage">,
  context: CommandContext,
): Promise<MessageTextOutcome> {
  const source = command.text;
  if (source.kind === "stdin" && !source.isExplicit && context.environment.isStdinTty) {
    return { failure: usageFailure("no message text: give the words, or pipe the text in") };
  }
  if (source.kind === "words") {
    return nonBlankText(source.text);
  }
  return nonBlankText(await context.environment.readStdin());
}

/** The request that queues the text for the seat, with only the options the caller gave. */
function sendRequestOf(command: CommandOf<"sendMessage">, text: string): SendMessageRequest {
  let request: SendMessageRequest = { seat: command.seat, text };
  if (command.idempotencyKey !== undefined) {
    request = { ...request, idempotencyKey: command.idempotencyKey };
  }
  if (command.delivery !== undefined) {
    request = { ...request, delivery: command.delivery };
  }
  if (command.verbatim === true) {
    request = { ...request, verbatim: true };
  }
  if (command.workId !== undefined) {
    request = { ...request, workId: command.workId };
  }
  return request;
}

/** What the state means for the sender and its next step, as one clause after a failure's reason; "" for none. */
function meaningClause(row: DeliveryStatusResult): string {
  const { means, next } = deliveryMeaning(row);
  const parts = [means, next].filter((part) => part !== undefined);
  if (parts.length === 0) {
    return "";
  }
  return ` (${parts.join("; ")})`;
}

/**
 * Why a message that reached a terminal state other than `confirmed` is a failure of the command. The reason ends
 * with what the state means for the sender, since a caller that reads only "failed" cannot tell a message that typed
 * nothing from one that may have been read.
 */
function verdictFailure(row: DeliveryStatusResult): CliFailure {
  if (row.state === "failed") {
    return {
      exitCode: EXIT_CODE.deliveryFailed,
      error: "DELIVERY_FAILED",
      reason: `message ${row.messageId} failed: ${row.failureReason ?? "no reason was recorded"}${meaningClause(row)}`,
    };
  }
  return {
    exitCode: EXIT_CODE.deliveryFailed,
    error: "DELIVERY_UNVERIFIABLE",
    reason: `message ${row.messageId} was never confirmed in the seat's transcript${meaningClause(row)}`,
  };
}

/**
 * Why a wait ended with the message still moving. A wait that ran out of time says so. One that lost its
 * connection says that instead, and that the daemon still holds the message, because a caller who read only
 * "unsettled" would send it again.
 */
function unsettledReason(input: {
  readonly messageId: string;
  readonly waited: Extract<WaitOutcome, { readonly kind: "unsettled" }>;
}): string {
  const { messageId, waited } = input;
  if (waited.lostRead === undefined) {
    return `message ${messageId} did not settle within ${WAIT_DEADLINE_MS / MS_PER_SECOND} s; it is ${waited.last.state}`;
  }
  return `message ${messageId} was ${waited.last.state} when the daemon stopped answering: ${failureOf(waited.lostRead).reason}; it may still be delivered, so do not send it again (seatd deliveryStatus ${messageId} says where it stands)`;
}

/** What the spinner says while the message is in the state. */
function waitText(state: string): string {
  return `waiting for the verdict: ${state}`;
}

/** The spinner turned while the wait follows the message, drawn only on a terminal. */
function waitSpinner(accepted: SendMessageResult, context: CommandContext): Spinner {
  return startSpinner({
    output: context.report.output,
    look: context.report.looks.err,
    isJson: context.report.isJson,
    text: waitText(accepted.state),
    now: () => performance.now(),
  });
}

/**
 * Follows the queued message to a verdict and reports it: 0 when confirmed, 5 otherwise. When the row
 * cannot be read, the daemon still holds the message in its outbox and will deliver it, so the failure
 * names the id and carries the accepted result: a caller that sees only a lost connection would send it
 * again, and the seat would get it twice.
 */
async function awaitVerdict(accepted: SendMessageResult, context: CommandContext): Promise<number> {
  const { messageId } = accepted;
  const spinner = waitSpinner(accepted, context);
  let waited: WaitOutcome;
  try {
    waited = await waitForVerdict({
      edges: {
        read: () => context.client.deliveryStatus(messageId),
        ...(context.client.hello.capabilities.includes(DELIVERY_WAIT_CAPABILITY) && {
          change: (afterState: string, timeoutMs: number) =>
            context.client.deliveryStatus(messageId, { afterState, timeoutMs }),
        }),
        now: () => performance.now(),
        sleep: (milliseconds: number) => Bun.sleep(milliseconds),
        observe: (row: DeliveryStatusResult) => spinner.say(waitText(row.state)),
      },
    });
  } finally {
    await spinner.stop();
  }
  switch (waited.kind) {
    case "unreadable": {
      const failure = failureOf(waited.failure);
      return reportFailure(context.report, {
        failure: {
          ...failure,
          reason: `${failure.reason}; message ${messageId} was already queued and may still be delivered, so do not send it again (seatd deliveryStatus ${messageId} says where it stands)`,
        },
        result: sendMessageWire(accepted),
      });
    }
    case "unsettled":
      return reportFailure(context.report, {
        failure: {
          exitCode: EXIT_CODE.deliveryFailed,
          error: "DELIVERY_UNSETTLED",
          reason: unsettledReason({ messageId, waited }),
        },
        result: deliveryRowWire(waited.last),
      });
    case "settled":
      if (waited.row.state === "confirmed") {
        return reportSuccess(
          context.report,
          viewOf({
            wire: deliveryRowWire(waited.row),
            out: deliveredBlock(waited.row, context.report.looks.out),
          }),
        );
      }
      return reportFailure(context.report, {
        failure: verdictFailure(waited.row),
        result: deliveryRowWire(waited.row),
      });
    default: {
      const unreachable: never = waited;
      throw new Error(`a wait ended in a way this build does not know: ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * `sendMessage`: queues the text for the seat. The sender is whoever the token is, stamped by the daemon;
 * none is sent from here. With `--wait`, follows the message until it is confirmed, unverifiable or
 * failed, or until the deadline passes.
 */
export async function sendMessageCommand(
  command: CommandOf<"sendMessage">,
  context: CommandContext,
): Promise<number> {
  const resolved = await messageTextOf(command, context);
  if ("failure" in resolved) {
    return reportFailure(context.report, { failure: resolved.failure });
  }
  const outcome = await context.client.sendMessage(sendRequestOf(command, resolved.text));
  if (!(command.isWait && outcome.ok)) {
    return reportOutcome(context.report, {
      outcome,
      view: (result: SendMessageResult) =>
        viewOf({
          wire: sendMessageWire(result),
          out: queuedBlock({ seat: command.seat, result, look: context.report.looks.out }),
        }),
    });
  }
  // The id is the only handle on a message the daemon now owns. It goes out before the wait starts, so a
  // caller that is killed, times out or loses the connection mid-wait still knows what was queued.
  context.report.output.err(
    `seatd sendMessage: message ${outcome.value.messageId} accepted (${outcome.value.state}) for ${command.seat}; waiting for its verdict`,
  );
  return awaitVerdict(outcome.value, context);
}

/** `deliveryStatus`: where a queued message stands. */
export async function deliveryStatusCommand(
  command: CommandOf<"deliveryStatus">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.deliveryStatus(command.messageId);
  return reportOutcome(context.report, {
    outcome,
    view: (row: DeliveryStatusResult) =>
      viewOf({
        wire: deliveryRowWire(row),
        out: deliveryBlock(row, { look: context.report.looks.out, now: Date.now() }),
      }),
  });
}

/** `withdrawMessage`: takes back a message nothing was sent of yet. */
export async function withdrawMessageCommand(
  command: CommandOf<"withdrawMessage">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.withdrawMessage(command.messageId);
  return reportOutcome(context.report, {
    outcome,
    view: ({ messageId }: { readonly messageId: string }) =>
      viewOf({
        wire: { messageId, withdrawn: true },
        out: withdrawnBlock(messageId, context.report.looks.out),
      }),
  });
}
