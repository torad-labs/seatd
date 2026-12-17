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

/** Where `agy` cut a long step's text short: it keeps the start and the end, and says how many bytes it left out. */
const CUT_MARK = /\n<truncated (?<omitted>\d+) bytes>\n/u;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What ACP streamed past a text `agy` cut short in its step, or undefined where its start is not found. */
function pastCutText(streamed: string, said: string, cut: RegExpExecArray): string | undefined {
  const head = said.slice(0, cut.index);
  const tail = said.slice(cut.index + cut[0].length);
  const at = streamed.indexOf(head);
  if (at === -1) {
    return undefined;
  }
  const length = encoder.encode(head + tail).length + Number(cut.groups?.omitted);
  return decoder.decode(encoder.encode(streamed.slice(at)).subarray(length));
}

/**
 * What ACP has streamed past an attempt `agy` threw away, given the turn's text so far and the attempt's text as its
 * step holds it: that much is already the next try's. The attempt is the first place its text stands, since a new
 * try often opens with the same words, and it is as long as its step says, counting what `agy` cut from a long one.
 * Where the attempt had no text (cut off while still thinking, or empty) or is not found, all of the turn's text is
 * kept as drawn: text kept is never drawn a second time, where text forgotten would be.
 */
function streamedPastAttempt(drawn: string, attempt: string): string {
  const said = attempt.trim();
  const text = drawn.trimStart();
  const cut = CUT_MARK.exec(said);
  if (cut !== null) {
    return pastCutText(text, said, cut) ?? drawn;
  }
  const at = text.indexOf(said);
  if (said.length === 0 || at === -1) {
    return drawn;
  }
  return text.slice(at + said.length);
}

/**
 * How many bytes of `agy`'s own text a tail it cut short stands for: what the tail keeps and what its mark says was
 * left out. Undefined for a tail with no cut mark.
 */
function cutTailBytes(tail: string): number | undefined {
  const cut = CUT_MARK.exec(tail);
  if (cut === null) {
    return undefined;
  }
  const kept = tail.slice(0, cut.index) + tail.slice(cut.index + cut[0].length);
  return encoder.encode(kept).length + Number(cut.groups?.omitted);
}

/** A tail that stands only for `bytes` still to come: what ACP has to repeat of a reply `agy` cut short. */
function cutTailOf(bytes: number): string {
  if (bytes <= 0) {
    return "";
  }
  return `\n<truncated ${bytes} bytes>\n`;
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
  // ACP streams what the transcript cut whole, so a cut tail is matched by how much comes, not by its words.
  const bytes = cutTailBytes(tail);
  if (bytes !== undefined) {
    return { tail: cutTailOf(bytes - encoder.encode(text).length), isLate: true };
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

/**
 * What the turn's text holds past a step of calls that `agy` wrote `content` in: what ACP said after that step's
 * text, which may follow text no step holds. All of it where the step's text is not found.
 */
function textPastStep(text: string, content: string): string {
  const said = content.trim();
  const at = text.indexOf(said);
  if (said.length === 0 || at === -1) {
    return text;
  }
  return text.slice(at + said.length);
}

/** Whether ACP streamed all of a reply step's text. */
function isStreamedWhole(step: { readonly content: string; readonly drawn: string }): boolean {
  const whole = step.content.trim();
  return whole.length > 0 && step.drawn.trim().endsWith(whole);
}

export type { LateReply };
export { isStreamedWhole, lateReplyOf, replyTailOf, streamedPastAttempt, textPastStep };
