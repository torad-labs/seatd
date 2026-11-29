import type { TurnEntryAnswer } from "#features/messaging/turn-entry.port.ts";
import type { TurnEntryOutcome } from "#features/submit/turn-entry.service.ts";

const QUESTION_OPEN = "question-open";
const BOX_NOT_SHOWN = "box-not-shown";
const BOX_CHANGED_AFTER_ENTER = "box-changed-after-enter";

function erasedWords(
  outcome: TurnEntryOutcome,
): "what seatd typed was erased" | "what seatd typed may still be in the box" {
  if (outcome.isErased === true) {
    return "what seatd typed was erased";
  }
  return "what seatd typed may still be in the box";
}

/** The step a failed entry ended at, named so the sender can be told. */
function failureOf(outcome: TurnEntryOutcome): TurnEntryAnswer {
  if (outcome.kind === "notSeen") {
    return {
      kind: "refused",
      reason: "entry-failed",
      detail: `piece ${outcome.unseenPiece ?? 0} of ${outcome.pieceCount} was never seen in the box; ${erasedWords(outcome)}`,
    };
  }
  if (outcome.kind === "notCleared") {
    return {
      kind: "refused",
      reason: "entry-failed",
      detail: `the box kept the text after Enter, which was pressed once; ${erasedWords(outcome)}`,
    };
  }
  return {
    kind: "uncertain",
    reason: BOX_CHANGED_AFTER_ENTER,
    detail:
      "after Enter the box showed something other than the text or nothing, so seatd cannot say whether it went",
  };
}

/** A dialog or a missing box stopped the typing: held, with the pieces it left in the box when there are any. */
function pausedAnswer(outcome: TurnEntryOutcome): TurnEntryAnswer {
  const typedPieces = outcome.typedPieces ?? 0;
  let reason = BOX_NOT_SHOWN;
  if (outcome.pause === "dialog") {
    reason = QUESTION_OPEN;
  }
  if (typedPieces === 0) {
    return { kind: "held", reason };
  }
  return { kind: "held", reason, typedPieces };
}

/** Turns what the entry service answered into the TurnEntry port's answer. */
function settledOf(outcome: TurnEntryOutcome, isSeatIdle: boolean): TurnEntryAnswer {
  switch (outcome.kind) {
    case "entered":
      return { kind: "entered", isSeatIdle };
    case "boxNotEmpty":
      return { kind: "held", reason: "draft-in-box", box: outcome.box };
    case "paused":
      return pausedAnswer(outcome);
    case "dialogAfterEnter":
      return { kind: "heldAfterEnter", reason: QUESTION_OPEN };
    case "seatGone":
      return { kind: "seatGone" };
    case "screenTooSmall":
      return {
        kind: "refused",
        reason: "screen-too-small",
        detail: "the text has a line break and the screen is too short for a piece to hold one",
      };
    case "pasteMarkerInText":
    case "emptyText":
      return { kind: "refused", reason: "malformed", detail: outcome.kind };
    default:
      return failureOf(outcome);
  }
}

export { settledOf };
