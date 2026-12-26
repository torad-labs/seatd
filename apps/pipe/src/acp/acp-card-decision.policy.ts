import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * What closed one approval card, as a typed outcome, decided before anything is written to the program that asked.
 * Desktop's answer is read once here (`cardOutcomeOf`); the translator's own reasons for closing a card (the
 * session ended, the person typed instead) are outcomes of their own. Only `approved` runs the call, and only for
 * the exact call the card showed: Desktop approving another call or changed arguments is a refusal, never a grant of
 * what was asked. A tool Desktop serves itself is the exception: Desktop may put its own arguments in place of the
 * caller's, and the call then goes to Desktop with those. Each program's settlement encodes the outcome its own way
 * (`agy`'s hook decision, Codex accept/decline).
 */

type CancelledBy = "session-ended" | "typed-over" | "turn-ended" | "dont-ask" | "withdrawn";

type CardOutcome =
  /** `input` is what Desktop put in place of the arguments of a call to a tool it serves itself. */
  | { readonly kind: "approved"; readonly input?: JsonRecord | undefined }
  /** The person declined, with the reason Desktop gave, if any. */
  | { readonly kind: "denied"; readonly reason: string | undefined }
  /** Desktop could not put the card to the person. */
  | { readonly kind: "unavailable"; readonly reason: string | undefined }
  /** An answer that is neither an allow nor a deny. */
  | { readonly kind: "invalid" }
  /** Desktop allowed something other than what the card showed: another call, or changed arguments. */
  | { readonly kind: "mismatched"; readonly what: "call" | "input" }
  /** Desktop's permissions forbid the call, whatever the person chose. */
  | { readonly kind: "prohibited" }
  | { readonly kind: "cancelled"; readonly by: CancelledBy };

/** The exact call a card showed: its input, keyed independently of object key order, and its tool call id. */
interface CardCall {
  readonly inputKey: string;
  readonly toolUseId: string;
}

/** Whose tool the card is about: Desktop's own, whose arguments Desktop may change, or another's. */
type CardOwner = "desktop" | "other";

function sortedJsonValue(_key: string, value: unknown): unknown {
  if (!isJsonRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .sort((a, b) => a.localeCompare(b))
      .map((key) => [key, value[key]]),
  );
}

/**
 * Exact input equality, independent of the order `agy`, MCP or Codex encoded object keys; arrays keep their
 * order.
 */
function permissionInputKey(input: JsonRecord): string {
  return JSON.stringify(input, sortedJsonValue);
}

function nonEmpty(reason: string | undefined): string | undefined {
  if (reason === undefined || reason.length === 0) {
    return undefined;
  }
  return reason;
}

/** The record wire can explain a refusal but never turn one into permission. */
function refusedCard(body: JsonRecord): Exclude<CardOutcome, { kind: "approved" }> {
  const reason = nonEmpty(stringField(body, "message"));
  if (body.refusalKind === "unavailable") {
    return { kind: "unavailable", reason };
  }
  if (body.refusalKind === "invalid") {
    return { kind: "invalid" };
  }
  if (body.refusalKind === "mismatched" && (body.mismatch === "call" || body.mismatch === "input")) {
    return { kind: "mismatched", what: body.mismatch };
  }
  return { kind: "denied", reason };
}

/** Desktop's `control_response` to a card showing `call`, read once into the outcome it decides. */
function cardOutcomeOf(response: JsonRecord, call: CardCall, owner: CardOwner): CardOutcome {
  if (response.subtype === "error") {
    return { kind: "unavailable", reason: nonEmpty(stringField(response, "error")) };
  }
  const body = recordField(response, "response");
  if (response.subtype === "success" && body?.behavior === "deny") {
    return refusedCard(body);
  }
  if (response.subtype !== "success" || body?.behavior !== "allow") {
    return { kind: "invalid" };
  }
  if (body.toolUseID !== undefined && body.toolUseID !== call.toolUseId) {
    return { kind: "mismatched", what: "call" };
  }
  if (body.updatedInput !== undefined) {
    const updated = recordField(body, "updatedInput");
    const isAsShown = updated !== undefined && permissionInputKey(updated) === call.inputKey;
    if (updated === undefined || !(isAsShown || owner === "desktop")) {
      return { kind: "mismatched", what: "input" };
    }
    if (!isAsShown) {
      return { kind: "approved", input: updated };
    }
  }
  return { kind: "approved" };
}

const CANCELLED_WORDS: Readonly<Record<CancelledBy, string>> = {
  "session-ended": "Session approval cancelled: the requesting session is no longer active.",
  "typed-over": "Session approval cancelled by a new chat message.",
  "turn-ended": "Session approval cancelled: the turn ended or was interrupted.",
  "dont-ask": "Session approval cancelled: Desktop switched to dontAsk.",
  withdrawn: "Session approval cancelled: the requesting session is no longer active.",
};

function withReason(words: string, reason: string | undefined): string {
  if (reason === undefined) {
    return `${words}.`;
  }
  return `${words}: ${reason}`;
}

/** The words for a card of the translator's own, about a call of a tool Desktop serves, that was refused. */
function refusalWordsOf(outcome: Exclude<CardOutcome, { kind: "approved" }>): string {
  switch (outcome.kind) {
    case "unavailable":
      return withReason("Desktop approval failed", outcome.reason);
    case "denied":
      return withReason("Desktop declined the call", outcome.reason);
    case "invalid":
      return "Desktop returned an invalid approval.";
    case "mismatched":
      if (outcome.what === "call") {
        return "Desktop answered a different tool call.";
      }
      return "Desktop returned arguments that cannot be read.";
    case "prohibited":
      return "Desktop permissions prohibit starting a session.";
    case "cancelled":
      return CANCELLED_WORDS[outcome.by];
    default:
      return outcome satisfies never;
  }
}

/** How Claude Code begins the result of a call the person declined, by which Desktop reads the call as declined. */
const DECLINED = "The user doesn't want to proceed with this tool use. The tool use was rejected";
const DECLINED_UNSAID = `${DECLINED} (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.`;

/**
 * What Desktop is shown as the result of a call the person declined: Claude Code's own words, with what the person said
 * where Desktop put it in them. Nothing for a call that anything but the person's word closed.
 */
function declinedResultOf(outcome: CardOutcome): string | undefined {
  if (outcome.kind === "denied") {
    const { reason } = outcome;
    if (reason?.startsWith(DECLINED) === true) {
      return reason;
    }
    return DECLINED_UNSAID;
  }
  if (outcome.kind === "cancelled" && outcome.by === "typed-over") {
    return DECLINED_UNSAID;
  }
  return undefined;
}

export type { CancelledBy, CardCall, CardOutcome, CardOwner };
export { cardOutcomeOf, declinedResultOf, nonEmpty, permissionInputKey, refusalWordsOf };
