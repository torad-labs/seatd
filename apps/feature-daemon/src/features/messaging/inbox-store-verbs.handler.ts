import type { InboxMessageAnswer } from "@seatd/protocol/inbox";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import {
  type InboxItem,
  type InboxStatusArguments,
  type InboxStatusResult,
  inboxStatusJson,
} from "@seatd/protocol/verb-inbox-status";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import {
  type ResolveSessionArguments,
  type ResolveSessionResult,
  resolveSessionJson,
} from "@seatd/protocol/verb-resolve-session";
import { invalidSeatNameFailure } from "@seatd/protocol/wire-refusals";
import { isoTimeOf } from "#kernel/iso-time.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { TurnInboxRepository } from "./turn-inbox.repository.ts";
import type { StoredTurnMessage } from "./turn-inbox.types.ts";
import { answerOf } from "./turn-inbox-answers.service.ts";

/*
 * The two reads of the turn inbox that need no live seat, on `seatd.sock` behind `durable-inbox`
 * (35-durable-turn-inbox.md sections 6.4 and 8): `resolveSession`, a session reference turned into a seat and its
 * socket, and `inboxStatus`, an item's stored answers read from the store alone, so it answers after its seat ended.
 */

/** What the two verbs read: the resolver over the daemon's seats, the store, and the seat a name reaches. */
interface InboxStoreFeatures {
  readonly sessionResolve: { resolve(ref: ResolveSessionArguments): ResolveSessionResult };
  readonly turnInbox: Pick<TurnInboxRepository, "find">;
  readonly seats: { seatOf(name: SeatName): SeatName };
}

type StoreContext = VerbContext<InboxStoreFeatures>;

function runResolveSession(context: StoreContext, args: ResolveSessionArguments): Promise<VerbReply> {
  const resolved = context.features.sessionResolve.resolve(args);
  return Promise.resolve({ kind: "reply", result: resolveSessionJson(resolved) });
}

/** An answer as the wire carries it: its fields, every one that is not undefined. */
function answerJsonOf(answer: InboxMessageAnswer): JsonObject {
  const json: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(answer)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      json[key] = value;
    }
  }
  return json;
}

/** His words and files, while the item is not over; a message that is over keeps none (section 3.3). */
function sentOf(stored: StoredTurnMessage): InboxItem | undefined {
  if (stored.finalAt !== undefined) {
    return undefined;
  }
  return {
    text: stored.sent.text,
    attachments: stored.sent.attachments.map((file) => {
      if (file.name === undefined) {
        return { path: file.path };
      }
      return { path: file.path, name: file.name };
    }),
    at: isoTimeOf(stored.admittedAt),
  };
}

function statusOf(stored: StoredTurnMessage | undefined): InboxStatusResult {
  if (stored === undefined) {
    return { kind: "refused", reason: "unknown-id" };
  }
  return {
    kind: "found",
    seat: stored.seat,
    id: stored.id,
    answers: stored.answers.map((answer) => answerJsonOf(answerOf(answer))),
    sent: sentOf(stored),
  };
}

function runInboxStatus(context: StoreContext, args: InboxStatusArguments): Promise<VerbReply> {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  const { turnInbox, seats } = context.features;
  const stored = turnInbox.find(seats.seatOf(seat.value), args.id);
  return Promise.resolve({ kind: "reply", result: inboxStatusJson(statusOf(stored)) });
}

/** The verbs the turn inbox's store and addressing are read through. */
function inboxStoreVerbs(features: InboxStoreFeatures): {
  readonly resolveSession: VerbHandler<ResolveSessionArguments, VerbReply>;
  readonly inboxStatus: VerbHandler<InboxStatusArguments, VerbReply>;
} {
  return {
    resolveSession: handlerOf(features, { run: runResolveSession }),
    inboxStatus: handlerOf(features, { run: runInboxStatus }),
  };
}

export type { InboxStoreFeatures };
export { inboxStoreVerbs };
