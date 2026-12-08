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
 * The reason a row fails when its seat's input held text at its turn: a draft someone is writing, or a message the
 * program moved back to its input. Nothing was typed and that text is as it was found, so a resend is safe once the
 * input is empty.
 */
export const DRAFT_IN_INPUT = "draft in the input box: nothing pasted";

/** The reason a row fails when its seat's input region was not drawn at its turn: nothing was typed into the seat. */
export const INPUT_HIDDEN = "input box hidden: nothing pasted";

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
