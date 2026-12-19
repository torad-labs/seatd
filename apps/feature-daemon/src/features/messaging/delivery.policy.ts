import type { InputKind } from "#kernel/input-box.ts";

/**
 * The shortest normalized message body a transcript may confirm (15-fleet-commands.md §4.4). A shorter one is
 * part of too many turns: `host: ok` is inside `host: okay, go ahead`.
 */
export const MIN_MATCH_LENGTH = 4;

/** Paste confirm window in wall ms (15-fleet-commands.md §4.2). */
export const PASTE_CONFIRM_WINDOW_MS = 180_000;

/**
 * How many distinct transcript claim keys a daemon run caches, unless its root passes another bound
 * (15-fleet-commands.md §4.4). Only the cache is bounded: a key it dropped is read back from the outbox.
 */
export const DEFAULT_MAX_CLAIM_KEYS = 2048;

/** How long the driver holds actuation when the frame shows a modal before giving up (15-fleet-commands.md §4.5). */
export const MODAL_HOLD_WINDOW_MS = 20_000;

/**
 * How long a row waits for its seat's program to draw the input box its harness profile names before it fails
 * with nothing pasted (15-fleet-commands.md §4.5). Claude Code takes a few seconds to draw it after it starts, more
 * on a busy machine.
 */
export const INPUT_WAIT_WINDOW_MS = 60_000;

/** The reason a row fails when its seat's program never drew its input box: nothing was typed into the seat. */
export const INPUT_NOT_SHOWN = "input box never shown: nothing pasted";

/**
 * How long a row waits while its seat's input holds text before it fails with nothing pasted. Long enough for a
 * program that is slow to take the message before it, whose words are still in its input after their Enter, and for
 * someone to finish and send what they were typing; short enough that a sender learns of text that will not go by
 * itself while it still waits for a verdict.
 */
export const DRAFT_WAIT_WINDOW_MS = 20_000;

/**
 * The reason a row fails when its seat's input held text for the whole of that wait: a draft someone is writing, or
 * a message the program moved back to its input. Nothing was typed and that text is as it was found, so a resend is
 * safe once the input is empty.
 */
export const DRAFT_IN_INPUT = "draft in the input box: nothing pasted";

/** The same when the screen carried no styles at all, so a dim next-prompt suggestion cannot be told from a draft. */
export const UNSTYLED_INPUT_BOX =
  "text in the input box, but the screen has no styles so a suggestion and a draft look alike: nothing pasted";

/** The same for a program that draws a composer and no box, where `submit-draft` cannot serve. */
export const DRAFT_IN_COMPOSER = "draft in the composer: nothing pasted";

/** The same when the screen carried no styles at all, so a dim placeholder cannot be told from a draft. */
export const UNSTYLED_COMPOSER =
  "text in the composer, but the screen has no styles so a suggestion and a draft look alike: nothing pasted";

/**
 * The same for a program whose profile names neither: its whole screen is read as its input, so any text on it
 * holds a message back. No draft is known to be there, and the reason says what seatd could not tell.
 */
export const SCREEN_HOLDS_TEXT = "no input box known and the screen holds text: nothing pasted";

/**
 * The reason for text found in what seatd reads as the seat's input; a kind not known is the box, the loop's default.
 * When `hasScreenStyles` is false, the screen carried no styles at all, so a dim suggestion or placeholder cannot be
 * told from typed text and the reason says so instead of reporting a draft.
 */
export function draftReasonOf(
  input: InputKind | undefined,
  options?: { readonly hasScreenStyles?: boolean | undefined },
):
  | typeof DRAFT_IN_INPUT
  | typeof UNSTYLED_INPUT_BOX
  | typeof DRAFT_IN_COMPOSER
  | typeof UNSTYLED_COMPOSER
  | typeof SCREEN_HOLDS_TEXT {
  const isUnstyled = options?.hasScreenStyles === false;
  switch (input) {
    case "composer":
      if (isUnstyled) {
        return UNSTYLED_COMPOSER;
      }
      return DRAFT_IN_COMPOSER;
    case "screen":
      return SCREEN_HOLDS_TEXT;
    default:
      if (isUnstyled) {
        return UNSTYLED_INPUT_BOX;
      }
      return DRAFT_IN_INPUT;
  }
}

/** The reason a row fails when its seat's input region was not drawn at its turn: nothing was typed into the seat. */
export const INPUT_HIDDEN = "input not drawn: nothing pasted";

/**
 * The name `deliveryStatus` gives a failure after which no key was sent to the seat, or null for every other reason,
 * which may have typed something. A caller reads the name, never the reason's words.
 */
export function failureKindOf(
  reason: string | undefined,
): "draft-in-input" | "draft-in-composer" | "screen-holds-text" | "input-hidden" | "input-not-shown" | null {
  switch (reason) {
    case DRAFT_IN_INPUT:
    case UNSTYLED_INPUT_BOX:
      return "draft-in-input";
    case DRAFT_IN_COMPOSER:
    case UNSTYLED_COMPOSER:
      return "draft-in-composer";
    case SCREEN_HOLDS_TEXT:
      return "screen-holds-text";
    case INPUT_HIDDEN:
      return "input-hidden";
    case INPUT_NOT_SHOWN:
      return "input-not-shown";
    default:
      return null;
  }
}

/** Collapses every run of whitespace (including newlines) to one space, then trims. */
export function normalizeText(text: string): string {
  return text.replaceAll(/\s+/gu, " ").trim();
}

/**
 * Collapses the caller's text so a body cannot forge a sender line (15-fleet-commands.md §4.3).
 * Runs of whitespace including newlines become one space; leading and trailing space is removed.
 */
export function collapseWhitespace(text: string): string {
  return normalizeText(text);
}

/**
 * Stamps the delivery with its sender (`${sender}: ${collapsed}`) byte-for-byte, so the
 * Fleet normalization on both sides compares like with like (15-fleet-commands.md §4.3).
 */
export function stampMessage(sender: string, text: string): string {
  return `${sender}: ${collapseWhitespace(text)}`;
}

/**
 * The caller's text inside a stamped message, what follows `${sender}: ` (15-fleet-commands.md §4.3). Every
 * message from one sender starts with the same stamp, so only the body tells one message's turn from another's.
 */
export function messageBody(stamped: string, sender: string): string {
  const stamp = `${sender}: `;
  if (stamped.startsWith(stamp)) {
    return stamped.slice(stamp.length);
  }
  return stamped;
}

/**
 * The match text stored over the stamped text: the normalized stamped text itself, which is what
 * TranscriptPort.countMatches counts (15-fleet-commands.md §4.4). The messaging service takes it from the
 * transcript port's own `normalize`, so it is made by the function the turns it is matched against are.
 */
export function normalizedHash(stamped: string): string {
  return normalizeText(stamped);
}
