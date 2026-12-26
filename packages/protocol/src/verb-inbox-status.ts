import { argumentsOf, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { memberOrUnknown, type OrUnknown, objectOf, requireString } from "./result-field-readers.ts";
import {
  DURABLE_INBOX_CAPABILITY,
  RESOLVE_SESSION_VERB,
  type ResolveSessionArguments,
  type ResolveSessionResult,
} from "./verb-resolve-session.ts";
import type { VerbShape as InboxStatusVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly inboxStatus: InboxStatusVerbShape<InboxStatusArguments, InboxStatusResult>;
  }
}

/*
 * `inboxStatus`, the turn inbox's store read on `seatd.sock` (35-durable-turn-inbox.md section 6.4): an item's stored
 * answers, for a seat that has no socket because its run ended or no daemon was up. It reads the store alone, so it
 * answers for as long as the store keeps the item, whatever became of its seat. Behind `durable-inbox`, which
 * `resolveSession` adds to the hello.
 */

const INBOX_STATUS_REFUSALS = ["unknown-id"] as const;

type InboxStatusRefusalReason = (typeof INBOX_STATUS_REFUSALS)[number];

/** The seat, by the name it was resolved under or any name it answers to while it runs, and the item's id. */
interface InboxStatusArguments {
  readonly seat: string;
  readonly id: string;
}

/** A file sent with his words, as the item names it (section 7). */
interface InboxItemAttachment {
  readonly path: string;
  readonly name?: string;
}

/** His words and files as sent, and when seatd stored them, ISO-8601 UTC (section 6.2). */
interface InboxItem {
  readonly text: string;
  readonly attachments: readonly InboxItemAttachment[];
  readonly at: string;
}

/**
 * The item's answers as they were written, oldest first, the last one where it stands. A field this build does not
 * know is kept (section 6.1). `sent`, the wire's `item`, is there while the item is not over.
 */
interface InboxStatusFound {
  readonly kind: "found";
  readonly seat: string;
  readonly id: string;
  readonly answers: readonly JsonObject[];
  readonly sent: InboxItem | undefined;
}

/** The store holds no item of that id for that seat: never stored, or past its keeping. */
interface InboxStatusRefusal {
  readonly kind: "refused";
  readonly reason: OrUnknown<InboxStatusRefusalReason>;
}

type InboxStatusResult = InboxStatusFound | InboxStatusRefusal;

function parseInboxStatus(args: JsonObject | undefined): ParseResult<InboxStatusArguments> {
  const fields = argumentsOf(args);
  const seat = requireStringField(fields, "seat");
  if (!seat.ok) {
    return seat;
  }
  const id = requireStringField(fields, "id");
  if (!id.ok) {
    return id;
  }
  if (id.value === "") {
    return malformed("id must not be empty");
  }
  return ok({ seat: seat.value, id: id.value });
}

function readAnswers(fields: JsonObject): ParseResult<readonly JsonObject[]> {
  const { answers } = fields;
  if (!Array.isArray(answers)) {
    return malformed("reply has no answers");
  }
  const read: JsonObject[] = [];
  for (const answer of answers) {
    const record = objectOf(answer);
    if (!(record.ok && typeof record.value.receipt === "string")) {
      return malformed("reply holds an answer with no receipt");
    }
    read.push(record.value);
  }
  return ok(read);
}

function readAttachment(value: JsonValue): InboxItemAttachment | undefined {
  const record = objectOf(value);
  if (!(record.ok && typeof record.value.path === "string")) {
    return undefined;
  }
  const { path, name } = record.value;
  if (typeof name === "string") {
    return { path, name };
  }
  return { path };
}

function readItem(fields: JsonObject): ParseResult<InboxItem | undefined> {
  if (fields.item === undefined) {
    return ok(undefined);
  }
  const record = objectOf(fields.item);
  if (!record.ok) {
    return malformed("reply's item is not an object");
  }
  const { text, attachments, at } = record.value;
  if (typeof text !== "string" || typeof at !== "string" || !Array.isArray(attachments)) {
    return malformed("reply's item needs text, attachments and at");
  }
  const files: InboxItemAttachment[] = [];
  for (const attachment of attachments) {
    const file = readAttachment(attachment);
    if (file === undefined) {
      return malformed("reply's item holds an attachment with no path");
    }
    files.push(file);
  }
  return ok({ text, attachments: files, at });
}

function readInboxStatusResult(result: JsonValue): ParseResult<InboxStatusResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const fields = shape.value;
  if (typeof fields.refused === "string") {
    return ok({
      kind: "refused",
      reason: memberOrUnknown(fields, "refused", { members: INBOX_STATUS_REFUSALS }),
    });
  }
  const seat = requireString(fields, "seat");
  const id = requireString(fields, "id");
  const answers = readAnswers(fields);
  const sent = readItem(fields);
  for (const read of [seat, id, answers, sent]) {
    if (!read.ok) {
      return read;
    }
  }
  if (!(seat.ok && id.ok && answers.ok && sent.ok)) {
    return malformed("invalid inboxStatus reply");
  }
  return ok({ kind: "found", seat: seat.value, id: id.value, answers: answers.value, sent: sent.value });
}

function itemJson(sent: InboxItem): JsonObject {
  return { text: sent.text, attachments: sent.attachments.map((file) => ({ ...file })), at: sent.at };
}

/**
 * The reply's JSON. A refusal carries `durable: true`, as `unknown-id` does on a seat's socket (section 6.6): this
 * daemon keeps every item, so an id it does not hold was never stored or is past its keeping.
 */
function inboxStatusJson(result: InboxStatusResult): JsonObject {
  if (result.kind === "refused") {
    return { refused: result.reason, durable: true };
  }
  const found: JsonObject = { seat: result.seat, id: result.id, answers: [...result.answers] };
  if (result.sent === undefined) {
    return found;
  }
  return { ...found, item: itemJson(result.sent) };
}

const INBOX_STATUS_VERB: VerbSpec<InboxStatusArguments, InboxStatusResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: undefined,
  capability: DURABLE_INBOX_CAPABILITY,
  parseArguments: parseInboxStatus,
  readResult: readInboxStatusResult,
};

/**
 * The turn inbox's two verbs on `seatd.sock`, which the table spreads in as one entry: `resolveSession`, which adds
 * `durable-inbox` to the hello, and `inboxStatus`, behind it.
 */
const INBOX_STORE_VERBS: {
  readonly resolveSession: VerbSpec<ResolveSessionArguments, ResolveSessionResult>;
  readonly inboxStatus: VerbSpec<InboxStatusArguments, InboxStatusResult>;
} = {
  resolveSession: RESOLVE_SESSION_VERB,
  inboxStatus: INBOX_STATUS_VERB,
};

export type { InboxItem, InboxStatusArguments, InboxStatusResult };
export { INBOX_STATUS_VERB, INBOX_STORE_VERBS, inboxStatusJson };
