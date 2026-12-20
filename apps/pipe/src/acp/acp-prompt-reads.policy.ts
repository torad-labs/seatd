import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * Which of the prompts given to `agy` its transcript shows it read.
 *
 * `agy` writes a `USER_INPUT` step when it reads a prompt, and holds the prompt's request open for as long as the
 * background work it started runs, so the step is the earliest thing that says `agy` has a message. The step holds the
 * prompt's text between `<USER_REQUEST>` marks: every text block of the prompt, joined with nothing between them
 * (measured on 1,289 real steps `agy` had not cut short: 1,270 held the text sent, byte for byte).
 *
 * A read whose text is exactly one outstanding prompt's text is that prompt's read, and a sender is told so, so it may
 * not be a guess; it is also the read of each message given in that one prompt with the first. Part of a text proves
 * nothing: the message "1" is inside most longer ones. A read two prompts' text both match is neither's: either may
 * have been turned away. A read `agy` cut short is the first prompt's whose text starts so, or none's when that is not
 * plain. Any other read is taken by order, as `agy` reads its prompts in the order given: the oldest the turn waits on
 * (`withUnnamedRead`).
 *
 * Only a read says anything. That no read of a prompt has shown says nothing of it: `agy` can write the step after it
 * answers the prompt's request (measured, agy 1.5.17: a prompt sent as it stopped the running one was answered
 * `cancelled` at once and read afterwards, and a read reaches the transcript about a tenth of a second after its
 * prompt is sent).
 *
 * A prompt stays here until its read is matched, so a read written late is matched to its own prompt and not to a
 * later one with the same words. The list belongs to one `agy` conversation and starts empty with each.
 */

const OPEN = "<USER_REQUEST>\n";
const CLOSE = "\n</USER_REQUEST>";
/** What follows the prompt's text when `agy` adds its own note, which it does to nearly every step. */
const CLOSE_BEFORE_NOTE = `${CLOSE}\n<ADDITIONAL_METADATA>\n`;
/** Far more prompts than one conversation has outstanding; a read of one let go is a read no prompt explains. */
const MAX_SENT = 64;
/** Prefix `agy` prepends inside `<USER_REQUEST>` for every `USER_INPUT` step written in `plan` mode. */
const PLAN_PREFIX = "/plan ";

/** Whether a read's full body matches `sentBody`, directly or with `agy`'s plan-mode `/plan ` prefix. */
function matchesReadBody(sentBody: string, readBody: string): boolean {
  return readBody === sentBody || readBody === `${PLAN_PREFIX}${sentBody}`;
}

/** Whether a cut read's prefix matches `sentBody`, directly or with `agy`'s plan-mode `/plan ` prefix. */
function matchesCutBody(sentBody: string, cut: string): boolean {
  if (cut === "") {
    return false;
  }
  if (sentBody.startsWith(cut)) {
    return true;
  }
  return (
    cut.startsWith(PLAN_PREFIX) &&
    cut.length > PLAN_PREFIX.length &&
    sentBody.startsWith(cut.slice(PLAN_PREFIX.length))
  );
}

/** A prompt given to `agy` whose read has not been matched. */
interface SentPrompt {
  readonly uuid: string;
  /** The text `agy` writes when it reads the prompt: every text block, joined with nothing between them. */
  readonly body: string;
  /** The messages given with `uuid` in the one prompt, after it (`takeHeldBehind`): its read is theirs too. */
  readonly joined: readonly string[];
}

interface PromptReads {
  readonly sent: readonly SentPrompt[];
}

function createPromptReads(): PromptReads {
  return { sent: [] };
}

function bodyOfPrompt(prompt: readonly JsonRecord[]): string {
  return prompt
    .filter((block) => stringField(block, "type") === "text")
    .map((block) => stringField(block, "text") ?? "")
    .join("");
}

/** The prompt text a `USER_INPUT` step holds, or nothing when `agy` cut it short or wrote it in another shape. */
function bodyOfRead(step: {
  readonly content?: string | undefined;
  readonly isTruncated?: boolean | undefined;
}): string | undefined {
  const { content } = step;
  if (
    content === undefined ||
    step.isTruncated === true ||
    content.length < OPEN.length + CLOSE.length ||
    !content.startsWith(OPEN)
  ) {
    return undefined;
  }
  if (content.endsWith(CLOSE)) {
    return content.slice(OPEN.length, -CLOSE.length);
  }
  // The text may hold the same marks itself; the ones `agy` wrote are the last.
  const end = content.lastIndexOf(CLOSE_BEFORE_NOTE);
  if (end < OPEN.length) {
    return undefined;
  }
  return content.slice(OPEN.length, end);
}

/**
 * `agy` is being given this prompt again, in place of the last attempt, which it turned away. A copy given before that
 * one and not read `agy` still holds.
 */
function withPromptSent(
  reads: PromptReads,
  uuid: string,
  prompt: readonly JsonRecord[],
  joined: readonly string[] = [],
): PromptReads {
  const last = reads.sent.findLast((sent) => sent.uuid === uuid);
  const others = reads.sent.filter((sent) => sent !== last);
  return { sent: [...others, { uuid, body: bodyOfPrompt(prompt), joined }].slice(-MAX_SENT) };
}

/**
 * `agy` is being given this prompt. A copy of the message it was given before and has not read stays: `agy` holds
 * both and reads both, and each read of the text is this message's.
 */
function withPromptCopy(
  reads: PromptReads,
  uuid: string,
  prompt: readonly JsonRecord[],
  joined: readonly string[] = [],
): PromptReads {
  return { sent: [...reads.sent, { uuid, body: bodyOfPrompt(prompt), joined }].slice(-MAX_SENT) };
}

/** `agy` turned away the prompt `uuid` was last given in: the messages given with it there are not in its queue. */
function withJoinedTurnedAway(reads: PromptReads, uuid: string): PromptReads {
  const at = reads.sent.findLastIndex((sent) => sent.uuid === uuid);
  const last = reads.sent[at];
  if (last === undefined || last.joined.length === 0) {
    return reads;
  }
  return { sent: reads.sent.with(at, { ...last, joined: [] }) };
}

/** What a read says: the message whose prompt it is the read of, and the messages given with it in that prompt. */
interface PromptRead {
  readonly reads: PromptReads;
  readonly read: string | undefined;
  readonly joined: readonly string[];
}

/**
 * The transcript shows a read: the uuid of the prompt it is the read of, when it is exactly one message's (the first of
 * its copies), and the messages given with it.
 */
function withRead(
  reads: PromptReads,
  step: { readonly content?: string | undefined; readonly isTruncated?: boolean | undefined },
): PromptRead {
  const body = bodyOfRead(step);
  if (body === undefined) {
    return { reads, read: undefined, joined: [] };
  }
  const matches = reads.sent.filter((sent) => matchesReadBody(sent.body, body));
  const [match] = matches;
  if (match === undefined || matches.some((other) => other.uuid !== match.uuid)) {
    return { reads, read: undefined, joined: [] };
  }
  return {
    reads: { sent: reads.sent.filter((sent) => sent !== match) },
    read: match.uuid,
    joined: match.joined,
  };
}

/** The start of the prompt text a `USER_INPUT` step `agy` cut short holds, or nothing for any other step. */
function cutBodyOfRead(step: {
  readonly content?: string | undefined;
  readonly isTruncated?: boolean | undefined;
}): string | undefined {
  const { content } = step;
  if (content === undefined || !content.startsWith(OPEN) || bodyOfRead(step) !== undefined) {
    return undefined;
  }
  return content.slice(OPEN.length);
}

/**
 * A read `agy` cut short (`cut`, the start of the text it holds): the read of the first copy, in the order `agy` was
 * given them and reads them, whose text starts so, and of none when none does. A copy of a message whose turn is over
 * counts too: `agy` still reads it, and a later message whose text starts the same is not read by it. The table holds
 * only what `agy` has yet to read, so the texts of every prompt given to this `agy` (`own`, in the order given) say
 * which it is: the first that starts so, when it is no longer in the table, was read already, and so is this.
 */
function withCutRead(reads: PromptReads, cut: string | undefined, own: readonly string[] = []): PromptRead {
  const isFit = (body: string): boolean => cut !== undefined && matchesCutBody(body, cut);
  const candidate = reads.sent.find((sent) => isFit(sent.body));
  const first = own.find(isFit);
  if (candidate === undefined || (first !== undefined && first !== candidate.body)) {
    return { reads, read: undefined, joined: [] };
  }
  return {
    reads: { sent: reads.sent.filter((sent) => sent !== candidate) },
    read: candidate.uuid,
    joined: candidate.joined,
  };
}

/** What a read whose whole text names no prompt (`withRead`) holds, and the oldest prompt the turn waits on. */
interface UnnamedRead {
  /** The start of the text of a read `agy` cut short (`cutBodyOfRead`). */
  readonly cut: string | undefined;
  /** The whole text of a read `agy` did not cut short (`bodyOfRead`). */
  readonly body: string | undefined;
  readonly oldest: string | undefined;
  /** The texts of the prompts given to this `agy`, in the order given (`ownBodies`). */
  readonly own?: readonly string[] | undefined;
}

/** Whether `copy`, the text of a prompt a lost `agy` held unread, is what `read` holds. */
function isReadOf(copy: string, read: UnnamedRead): boolean {
  if (read.body !== undefined) {
    return matchesReadBody(copy, read.body);
  }
  return read.cut !== undefined && matchesCutBody(copy, read.cut);
}

/** Whether a cut read's start fits a prompt given to this `agy`, read or not: a prompt of its own explains the read. */
function isOwnCut(read: UnnamedRead): boolean {
  const { cut } = read;
  return cut !== undefined && (read.own ?? []).some((body) => matchesCutBody(body, cut));
}

/**
 * A read whose whole text names no prompt. First, a read of a copy a lost `agy` kept unread (`lost`, by their texts),
 * which is no prompt of this `agy`'s: `agy` reads such a copy first, with the next prompt it takes, as it reads one it
 * kept through a Stop (agy 1.5.32). It is the read of the messages the copy carried that this `agy` was given again
 * and waits to read. Whether `agy` reads such a copy is not known, so a cut read that could be the copy's or that of a
 * prompt given again starting with the same words is the read of every message either carried: one taken as read too
 * soon is shown early, and `agy` still reads it from the prompt it holds unless it exits first, when it is not given
 * again; one left unread would be given to `agy` once more and run twice. Else a cut read is the read of the prompt
 * `withCutRead` says, or of none when the start it holds fits a prompt given to this `agy` (`own`) that `withCutRead`
 * declines: that read is explained by a prompt of this `agy`'s, so order says nothing of it, and the message waits for
 * a read that names it. Only a read no prompt of this `agy`'s explains, whose text `agy` wrote in a shape the bridge
 * does not know (about 1.5% of reads), is taken by the order `agy` reads its prompts in: the read of the first prompt
 * given carrying the oldest message the turn waits on (`oldest`).
 */
function withUnnamedRead(
  reads: PromptReads,
  lost: readonly SentPrompt[],
  read: UnnamedRead,
): PromptRead & { readonly lost: readonly SentPrompt[]; readonly isByOrder: boolean } {
  const copy = lost.find((kept) => isReadOf(kept.body, read));
  if (copy !== undefined) {
    const cut = withCutRead(reads, read.cut, read.own);
    const carried = [copy.uuid, ...copy.joined];
    if (cut.read !== undefined) {
      carried.push(cut.read, ...cut.joined);
    }
    const given = carried.filter((uuid, at) => isAwaitingRead(reads, uuid) && carried.indexOf(uuid) === at);
    // The prompt stays in the table: where `agy` read the copy, it still reads the prompt next.
    return {
      reads,
      read: undefined,
      joined: given,
      lost: lost.filter((kept) => kept !== copy),
      isByOrder: false,
    };
  }
  const cut = withCutRead(reads, read.cut, read.own);
  if (cut.read !== undefined || isOwnCut(read)) {
    return { ...cut, lost, isByOrder: false };
  }
  const { oldest } = read;
  const first = reads.sent.find(
    (sent) => oldest !== undefined && (sent.uuid === oldest || sent.joined.includes(oldest)),
  );
  return {
    reads: { sent: reads.sent.filter((sent) => sent !== first) },
    read: first?.uuid ?? oldest,
    joined: first?.joined ?? [],
    lost,
    isByOrder: true,
  };
}

/** True while no read has been matched to a prompt carrying the message: `agy`'s transcript has not shown it has it. */
function isAwaitingRead(reads: PromptReads, uuid: string): boolean {
  return reads.sent.some((sent) => sent.uuid === uuid || sent.joined.includes(uuid));
}

/** True while the specific prompt carrying `uuid` followed by `joined` still awaits its read. */
function isJoinedPromptAwaitingRead(
  reads: PromptReads,
  uuid: string,
  joined: readonly { readonly uuid: string }[],
): boolean {
  return reads.sent.some(
    (sent) =>
      sent.uuid === uuid &&
      sent.joined.length === joined.length &&
      joined.every((given, index) => sent.joined[index] === given.uuid),
  );
}

export type { PromptRead, PromptReads, SentPrompt };
export {
  bodyOfPrompt,
  bodyOfRead,
  createPromptReads,
  cutBodyOfRead,
  isAwaitingRead,
  isJoinedPromptAwaitingRead,
  matchesCutBody,
  matchesReadBody,
  withCutRead,
  withJoinedTurnedAway,
  withPromptCopy,
  withPromptSent,
  withRead,
  withUnnamedRead,
};
