import type { JsonRecord } from "./acp.types.ts";
import {
  bodyOfPrompt,
  bodyOfRead,
  hasCompetingLostPrefix,
  isPlanPrefixCut,
  matchesCutBody,
  matchesReadBody,
  type OwnPrompt,
  ownBodyOf,
  ownIsPlan,
  type ReadMatchOptions,
  type SentPrompt,
} from "./acp-prompt-read-match.policy.ts";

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

/** Far more prompts than one conversation has outstanding; a read of one let go is a read no prompt explains. */
const MAX_SENT = 64;

type PromptMetadata =
  | readonly string[]
  | { readonly joined?: readonly string[] | undefined; readonly isPlanMode?: boolean | undefined };

interface PromptReads {
  readonly sent: readonly SentPrompt[];
}

function createPromptReads(): PromptReads {
  return { sent: [] };
}

function isStringList(meta: PromptMetadata): meta is readonly string[] {
  return Array.isArray(meta);
}

function sentPromptOf(
  uuid: string,
  prompt: readonly JsonRecord[],
  meta: PromptMetadata | undefined,
): SentPrompt {
  let joined: readonly string[] = [];
  let isPlanMode = false;
  if (meta !== undefined) {
    if (isStringList(meta)) {
      joined = meta;
    } else {
      joined = meta.joined ?? [];
      isPlanMode = meta.isPlanMode === true;
    }
  }
  return {
    uuid,
    body: bodyOfPrompt(prompt),
    joined,
    ...(isPlanMode && { isPlanMode: true }),
  };
}

/**
 * `agy` is being given this prompt again, in place of the last attempt, which it turned away. A copy given before that
 * one and not read `agy` still holds.
 */
function withPromptSent(
  reads: PromptReads,
  uuid: string,
  prompt: readonly JsonRecord[],
  meta?: PromptMetadata,
): PromptReads {
  const last = reads.sent.findLast((sent) => sent.uuid === uuid);
  const others = reads.sent.filter((sent) => sent !== last);
  return { sent: [...others, sentPromptOf(uuid, prompt, meta)].slice(-MAX_SENT) };
}

/**
 * `agy` is being given this prompt. A copy of the message it was given before and has not read stays: `agy` holds
 * both and reads both, and each read of the text is this message's.
 */
function withPromptCopy(
  reads: PromptReads,
  uuid: string,
  prompt: readonly JsonRecord[],
  meta?: PromptMetadata,
): PromptReads {
  return { sent: [...reads.sent, sentPromptOf(uuid, prompt, meta)].slice(-MAX_SENT) };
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
  options?: ReadMatchOptions,
): PromptRead {
  const body = bodyOfRead(step);
  if (body === undefined) {
    return { reads, read: undefined, joined: [] };
  }
  const isPlan = options?.isPlanMode === true;
  const matches = reads.sent.filter((sent) =>
    matchesReadBody(sent.body, body, isPlan || sent.isPlanMode === true),
  );
  const [match] = matches;
  if (
    match === undefined ||
    matches.some((other) => other.uuid !== match.uuid) ||
    hasCompetingLostPrefix(match, body, options)
  ) {
    return { reads, read: undefined, joined: [] };
  }
  return {
    reads: { sent: reads.sent.filter((sent) => sent !== match) },
    read: match.uuid,
    joined: match.joined,
  };
}

/**
 * A read `agy` cut short (`cut`, the start of the text it holds): the read of the first copy, in the order `agy` was
 * given them and reads them, whose text starts so, and of none when none does. A copy of a message whose turn is over
 * counts too: `agy` still reads it, and a later message whose text starts the same is not read by it. The table holds
 * only what `agy` has yet to read, so the texts of every prompt given to this `agy` (`own`, in the order given) say
 * which it is: the first that starts so, when it is no longer in the table, was read already, and so is this.
 */
function withCutRead(
  reads: PromptReads,
  cut: string | undefined,
  own: readonly (string | OwnPrompt)[] = [],
  options?: { readonly isPlanMode?: boolean | undefined },
): PromptRead {
  const isPlan = options?.isPlanMode === true;
  const candidate = reads.sent.find(
    (sent) => cut !== undefined && matchesCutBody(sent.body, cut, isPlan || sent.isPlanMode === true),
  );
  const first = own.find(
    (entry) => cut !== undefined && matchesCutBody(ownBodyOf(entry), cut, ownIsPlan(entry, isPlan)),
  );
  if (candidate === undefined || (first !== undefined && ownBodyOf(first) !== candidate.body)) {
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
  readonly own?: readonly (string | OwnPrompt)[] | undefined;
  /** Whether `plan` mode is active when this read is matched. */
  readonly isPlanMode?: boolean | undefined;
}

/** Whether `copy`, the text of a prompt a lost `agy` held unread, is what `read` holds. */
function isReadOf(copy: SentPrompt, read: UnnamedRead): boolean {
  const isPlan = read.isPlanMode === true || copy.isPlanMode === true;
  if (read.body !== undefined) {
    return matchesReadBody(copy.body, read.body, isPlan);
  }
  return read.cut !== undefined && matchesCutBody(copy.body, read.cut, isPlan);
}

/** Whether a cut read's start fits a prompt given to this `agy`, read or not: a prompt of its own explains the read. */
function isOwnCut(read: UnnamedRead): boolean {
  const { cut } = read;
  if (cut === undefined) {
    return false;
  }
  const isPlan = read.isPlanMode === true;
  const own = read.own ?? [];
  // In plan mode, a cut that stopped inside `/plan ` carries zero body bytes and fits every plan-mode prompt.
  if (isPlanPrefixCut(cut) && (isPlan || own.some((entry) => ownIsPlan(entry, false)))) {
    return true;
  }
  return own.some((entry) => matchesCutBody(ownBodyOf(entry), cut, ownIsPlan(entry, isPlan)));
}

/**
 * A read whose whole text names no prompt. First, a read of a copy a lost `agy` kept unread (`lost`, by their texts),
 * which is no prompt of this `agy`'s: `agy` reads such a copy first, with the next prompt it takes, as it reads one it
 * kept through a Stop (agy 1.5.32). It is the read of the messages the copy carried that this `agy` was given again
 * and waits to read. Else a cut read is the read of the prompt `withCutRead` says, or of none when the start it holds
 * fits a prompt given to this `agy` (`own`) that `withCutRead` declines. Only a read no prompt of this `agy`'s
 * explains is taken by the order `agy` reads its prompts in: the read of the first prompt carrying `oldest`.
 */
function withUnnamedRead(
  reads: PromptReads,
  lost: readonly SentPrompt[],
  read: UnnamedRead,
): PromptRead & { readonly lost: readonly SentPrompt[]; readonly isByOrder: boolean } {
  const cutOptions = { isPlanMode: read.isPlanMode };
  const copy = lost.find((kept) => isReadOf(kept, read));
  if (copy !== undefined) {
    const cut = withCutRead(reads, read.cut, read.own, cutOptions);
    const carried = [copy.uuid, ...copy.joined];
    // A re-given opener may carry more messages now. A different prompt that happens to start with the
    // same text is not the copy's read: leave it waiting for its own step.
    if (cut.read === copy.uuid) {
      carried.push(...cut.joined);
    }
    const given = carried.filter((uuid, at) => isAwaitingRead(reads, uuid) && carried.indexOf(uuid) === at);
    return {
      reads,
      read: undefined,
      joined: given,
      lost: lost.filter((kept) => kept !== copy),
      isByOrder: false,
    };
  }
  const cut = withCutRead(reads, read.cut, read.own, cutOptions);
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

export type { PromptRead, PromptReads };
export {
  createPromptReads,
  isAwaitingRead,
  isJoinedPromptAwaitingRead,
  withCutRead,
  withJoinedTurnedAway,
  withPromptCopy,
  withPromptSent,
  withRead,
  withUnnamedRead,
};
