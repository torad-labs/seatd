import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * What closed one approval card, as a typed outcome, decided before anything is written to the program that asked.
 * Desktop's answer is read once here (`cardOutcomeOf`); the translator's own reasons for closing a card (it expired,
 * the session ended, the person typed instead) are outcomes of their own. Only `approved` runs the call, and only for
 * the exact call the card showed: Desktop approving another call or changed arguments is a refusal, never a grant of
 * what was asked. Each program's settlement encodes the outcome its own way (`agy`'s hook decision, Codex
 * accept/decline).
 */

type CancelledBy = "session-ended" | "typed-over" | "turn-ended" | "dont-ask" | "withdrawn";

type CardOutcome =
  | { readonly kind: "approved" }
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
  | { readonly kind: "cancelled"; readonly by: CancelledBy }
  /** Nobody answered in the time the card may wait. */
  | { readonly kind: "expired" };

/** The exact call a card showed: its input, keyed independently of object key order, and its tool call id. */
interface CardCall {
  readonly inputKey: string;
  readonly toolUseId: string;
}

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
function cardOutcomeOf(response: JsonRecord, call: CardCall): CardOutcome {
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
    if (updated === undefined || permissionInputKey(updated) !== call.inputKey) {
      return { kind: "mismatched", what: "input" };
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

interface SubjectWords {
  readonly failed: string;
  readonly declined: string;
  readonly invalid: string;
  readonly otherInput: string;
  readonly expired: string;
}

const SUBJECT_WORDS: Readonly<Record<"place" | "change", SubjectWords>> = {
  place: {
    failed: "Desktop session approval failed",
    declined: "Desktop declined the session location",
    invalid: "Desktop returned an invalid session approval.",
    otherInput: "Desktop approved different session arguments.",
    expired: "Desktop session approval timed out.",
  },
  change: {
    failed: "Desktop approval failed",
    declined: "Desktop declined the change",
    invalid: "Desktop returned an invalid approval.",
    otherInput: "Desktop approved different arguments.",
    expired: "Desktop change approval timed out.",
  },
};

function withReason(words: string, reason: string | undefined): string {
  if (reason === undefined) {
    return `${words}.`;
  }
  return `${words}: ${reason}`;
}

/** The words for a card the translator asked about a place (`start_session`) or a change, and refused. */
function refusalWordsOf(
  outcome: Exclude<CardOutcome, { kind: "approved" }>,
  subject: "place" | "change",
): string {
  const words = SUBJECT_WORDS[subject];
  switch (outcome.kind) {
    case "unavailable":
      return withReason(words.failed, outcome.reason);
    case "denied":
      return withReason(words.declined, outcome.reason);
    case "invalid":
      return words.invalid;
    case "mismatched":
      if (outcome.what === "call") {
        return "Desktop answered a different tool call.";
      }
      return words.otherInput;
    case "prohibited":
      return "Desktop permissions prohibit starting a session.";
    case "cancelled":
      return CANCELLED_WORDS[outcome.by];
    case "expired":
      return words.expired;
    default:
      return outcome satisfies never;
  }
}

export type { CancelledBy, CardCall, CardOutcome };
export { cardOutcomeOf, permissionInputKey, refusalWordsOf };
