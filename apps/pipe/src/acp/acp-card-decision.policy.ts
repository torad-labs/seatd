import type { JsonRecord } from "./acp.types.ts";
import { canonicalJsonOf, recordField, stringField } from "./acp-json.policy.ts";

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
    const isAsShown = updated !== undefined && canonicalJsonOf(updated) === call.inputKey;
    if (updated === undefined || !(isAsShown || owner === "desktop")) {
      return { kind: "mismatched", what: "input" };
    }
    if (!isAsShown) {
      return { kind: "approved", input: updated };
    }
  }
  return { kind: "approved" };
}

export type { CancelledBy, CardCall, CardOutcome, CardOwner };
export { cardOutcomeOf, nonEmpty };
