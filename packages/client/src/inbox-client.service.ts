import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { type InboxExchangeFailure, type InboxIo, runInboxExchange } from "./inbox-exchange.service.ts";

/*
 * High-level client for seatd's Turn Inbox (`<root>/inbox/<seat>.sock`, docs/harness-profiles.md): sends a turn,
 * inspects pending messages, or issues cancel/now/stop actions.
 */

type InboxClientFailure = InboxExchangeFailure;

const TRAILING_SLASHES = /\/+$/u;
const FINAL_RECEIPTS: ReadonlySet<string> = new Set([
  "settled",
  "unconfirmed",
  "handled-at-desk",
  "uncertain",
  "refused",
  "cancelled",
]);

interface InboxTurnOptions {
  readonly socketPath: string;
  readonly id: string;
  readonly text: string;
  readonly from?: string | undefined;
  /** A program wrote the text, not a person: the seat's program is told so, where its profile says how. */
  readonly isProgram?: boolean | undefined;
  readonly isNow?: boolean | undefined;
  readonly isWaiting?: boolean | undefined;
}

interface InboxTurnResult {
  readonly id: string;
  readonly receipt: string;
  readonly ahead: number | undefined;
  readonly holds: readonly string[];
  readonly lastAnswer: JsonObject;
}

interface InboxPendingSnapshot {
  readonly count: number;
  readonly answers: readonly JsonObject[];
}

type InboxControlAction =
  | { readonly cancel: string }
  | { readonly now: string; readonly acceptsQueued?: true }
  | { readonly stop: true };

interface TurnTracker {
  ahead: number | undefined;
  hasSentNow: boolean;
  isNowDone: boolean;
  lastAnswer: JsonObject | undefined;
  readonly holds: string[];
}

function stringFieldOf(record: JsonObject, key: string, fallback: string): string {
  const field = record[key];
  if (typeof field === "string") {
    return field;
  }
  return fallback;
}

function inboxSocketPathIn(root: string, seat: string): string {
  if (seat.length === 0 || seat.includes("/") || seat.includes("\u0000") || seat === "." || seat === "..") {
    throw new Error("inbox seat name must be a single directory entry");
  }
  const base = root.replace(TRAILING_SLASHES, "");
  return `${base}/inbox/${seat}.sock`;
}

function maybePromoteNow(options: InboxTurnOptions, state: TurnTracker, io: InboxIo, receipt: string): void {
  if (options.isNow === true && !state.hasSentNow && (receipt === "accepted" || receipt === "held")) {
    state.hasSentNow = true;
    io.writeRequest({ now: options.id });
  }
}

function isTurnComplete(options: InboxTurnOptions, state: TurnTracker, receipt: string): boolean {
  const canReturnEarly = options.isWaiting !== true && (options.isNow !== true || state.isNowDone);
  return (canReturnEarly && receipt === "accepted") || receipt === "entered" || FINAL_RECEIPTS.has(receipt);
}

function refusalOf(answer: JsonObject, reason: string): Result<never, InboxClientFailure> {
  return err({ code: "REFUSED", reason, answer });
}

/**
 * The answer to the `now` this client sent. A refusal fails the send, since the caller asked for the message to go
 * ahead of the running turn and it will not; the message itself stays queued. `already-entered` is not a failure:
 * the message already went.
 */
function handleNowAnswer(
  options: InboxTurnOptions,
  state: TurnTracker,
  answer: JsonObject,
): Result<InboxTurnResult, InboxClientFailure> | undefined {
  state.isNowDone = true;
  if (answer.receipt === "refused" && answer.reason !== "already-entered") {
    const reason = stringFieldOf(answer, "reason", "refused");
    return refusalOf(answer, `now refused: ${reason} (the message stays in the queue)`);
  }
  if (options.isWaiting !== true && state.lastAnswer !== undefined) {
    return ok({
      id: options.id,
      receipt: stringFieldOf(state.lastAnswer, "receipt", "accepted"),
      ahead: state.ahead,
      holds: state.holds,
      lastAnswer: state.lastAnswer,
    });
  }
  return undefined;
}

function advanceTurnState(
  options: InboxTurnOptions,
  state: TurnTracker,
  io: InboxIo,
  answer: JsonObject,
): Result<InboxTurnResult, InboxClientFailure> | undefined {
  if (options.isNow === true && answer.now === options.id) {
    return handleNowAnswer(options, state, answer);
  }
  if ((answer.id !== undefined && answer.id !== options.id) || typeof answer.receipt !== "string") {
    return undefined;
  }
  const { receipt } = answer;
  state.lastAnswer = answer;
  if (receipt === "accepted" && typeof answer.ahead === "number") {
    state.ahead = answer.ahead;
  } else if (receipt === "held" && typeof answer.reason === "string") {
    state.holds.push(answer.reason);
  }
  maybePromoteNow(options, state, io, receipt);
  if (receipt === "refused" || receipt === "cancelled" || receipt === "uncertain") {
    return refusalOf(answer, stringFieldOf(answer, "reason", receipt));
  }
  if (isTurnComplete(options, state, receipt)) {
    return ok({ id: options.id, receipt, ahead: state.ahead, holds: state.holds, lastAnswer: answer });
  }
  return undefined;
}

async function sendInboxTurn(
  options: InboxTurnOptions,
): Promise<Result<InboxTurnResult, InboxClientFailure>> {
  const state: TurnTracker = {
    ahead: undefined,
    hasSentNow: false,
    isNowDone: false,
    lastAnswer: undefined,
    holds: [],
  };
  return await runInboxExchange<InboxTurnResult>(options.socketPath, (io) => ({
    onOpen(): void {
      io.writeRequest({
        id: options.id,
        text: options.text,
        ...(options.from !== undefined && { from: options.from }),
        ...(options.isProgram === true && { program: true }),
      });
    },
    onLine: (answer: JsonObject): Result<InboxTurnResult, InboxClientFailure> | undefined =>
      advanceTurnState(options, state, io, answer),
    onClosed: (): Result<InboxTurnResult, InboxClientFailure> =>
      err({ code: "UNREACHABLE", reason: "inbox closed before answering" }),
  }));
}

async function listInboxPending(
  socketPath: string,
): Promise<Result<InboxPendingSnapshot, InboxClientFailure>> {
  const answers: JsonObject[] = [];
  return await runInboxExchange<InboxPendingSnapshot>(socketPath, (io) => ({
    onOpen(): void {
      io.writeRequest({ pending: true });
    },
    onLine(answer: JsonObject): Result<InboxPendingSnapshot, InboxClientFailure> | undefined {
      if (answer.pending !== true) {
        answers.push(answer);
        return undefined;
      }
      if (answer.receipt === "refused") {
        return refusalOf(answer, stringFieldOf(answer, "reason", "refused"));
      }
      let count = 0;
      if (typeof answer.count === "number") {
        ({ count } = answer);
      }
      return ok({ count, answers });
    },
    onClosed: (): Result<InboxPendingSnapshot, InboxClientFailure> =>
      err({ code: "UNREACHABLE", reason: "inbox closed before completing pending snapshot" }),
  }));
}

async function runInboxAction(
  socketPath: string,
  action: InboxControlAction,
): Promise<Result<JsonObject, InboxClientFailure>> {
  return await runInboxExchange<JsonObject>(socketPath, (io) => ({
    onOpen(): void {
      io.writeRequest(action);
    },
    onLine(answer: JsonObject): Result<JsonObject, InboxClientFailure> | undefined {
      if (answer.receipt === "refused") {
        return refusalOf(answer, stringFieldOf(answer, "reason", "refused"));
      }
      return ok(answer);
    },
    onClosed: (): Result<JsonObject, InboxClientFailure> =>
      err({ code: "UNREACHABLE", reason: "inbox closed before answering action" }),
  }));
}

export type {
  InboxClientFailure,
  InboxControlAction,
  InboxPendingSnapshot,
  InboxTurnOptions,
  InboxTurnResult,
};
export { inboxSocketPathIn, listInboxPending, runInboxAction, sendInboxTurn };
