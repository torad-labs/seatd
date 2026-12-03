/*
 * `agy` streams its reply over ACP and then writes the step to its transcript, two channels the bridge reads apart.
 * When the transcript's reply step ends a Desktop turn before ACP's last chunks are read, the rest of the reply is
 * drawn from the step, and the same text arriving late over ACP is known for what it is and not drawn again.
 */

/** What the reply step says past what ACP has drawn of it; nothing when ACP said all of it, or something else. */
function replyTailOf(drawn: string, content: string): string {
  const said = drawn.trimStart();
  const whole = content.trimStart();
  if (!whole.startsWith(said)) {
    return "";
  }
  return whole.slice(said.length);
}

/**
 * What ACP has streamed past an attempt `agy` threw away, given the turn's text so far and the attempt's text as its
 * step holds it: that much is already the next try's. Where the attempt had no text (cut off while still thinking,
 * or empty), or its text is not found, as when `agy` cut a long step's text short, all of the turn's text is kept
 * as drawn: text kept is never drawn a second time, where text forgotten would be.
 */
function streamedPastAttempt(drawn: string, attempt: string): string {
  const said = attempt.trim();
  const text = drawn.trimStart();
  if (said.length === 0) {
    return drawn;
  }
  if (text.startsWith(said)) {
    return text.slice(said.length);
  }
  const at = text.lastIndexOf(said);
  if (at === -1) {
    return drawn;
  }
  return text.slice(at + said.length);
}

interface LateReply {
  /** What of the drawn tail ACP has still to repeat. */
  readonly tail: string;
  /** True when the chunk repeats the tail and is not drawn. */
  readonly isLate: boolean;
}

function matchPrefix(tail: string, piece: string): LateReply | undefined {
  if (tail.startsWith(piece)) {
    return { tail: tail.slice(piece.length), isLate: true };
  }
  if (piece.trimEnd() === tail) {
    return { tail: "", isLate: true };
  }
  return undefined;
}

/** Reads one late ACP chunk against the tail already drawn; `hasRead` is whether any of it came yet. */
function lateReplyOf(tail: string, text: string, hasRead: boolean): LateReply {
  if (text.length === 0) {
    return { tail, isLate: true };
  }
  const exact = matchPrefix(tail, text);
  if (exact !== undefined) {
    return exact;
  }
  if (!hasRead) {
    const trimmed = text.trimStart();
    if (trimmed.length === 0) {
      return { tail, isLate: true };
    }
    const aligned = matchPrefix(tail.trimStart(), trimmed);
    if (aligned !== undefined) {
      return aligned;
    }
  }
  return { tail: "", isLate: false };
}

export type { LateReply };
export { lateReplyOf, replyTailOf, streamedPastAttempt };
