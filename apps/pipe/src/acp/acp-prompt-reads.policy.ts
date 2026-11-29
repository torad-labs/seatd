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
 * not be a guess. Part of a text proves nothing: the message "1" is inside most longer ones. A read two prompts' text
 * both match is neither's: either may have been turned away. A read `agy` cut short, or wrote in a shape the bridge
 * does not know, is no prompt's.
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

/** A prompt given to `agy` whose read has not been matched. */
interface SentPrompt {
  readonly uuid: string;
  /** The text `agy` writes when it reads the prompt: every text block, joined with nothing between them. */
  readonly body: string;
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

/** `agy` is being given this prompt. A message given again takes the place of its earlier attempt. */
function withPromptSent(reads: PromptReads, uuid: string, prompt: readonly JsonRecord[]): PromptReads {
  const others = reads.sent.filter((sent) => sent.uuid !== uuid);
  return { sent: [...others, { uuid, body: bodyOfPrompt(prompt) }].slice(-MAX_SENT) };
}

/** The transcript shows a read: the uuid of the prompt it is the read of, when it is exactly one prompt's. */
function withRead(
  reads: PromptReads,
  step: { readonly content?: string | undefined; readonly isTruncated?: boolean | undefined },
): { readonly reads: PromptReads; readonly read: string | undefined } {
  const body = bodyOfRead(step);
  const matches = reads.sent.filter((sent) => sent.body === body);
  const [match] = matches;
  if (match === undefined || matches.length > 1) {
    return { reads, read: undefined };
  }
  return { reads: { sent: reads.sent.filter((sent) => sent !== match) }, read: match.uuid };
}

/** True while no read has been matched to the prompt: `agy`'s transcript has not shown that it has it. */
function isAwaitingRead(reads: PromptReads, uuid: string): boolean {
  return reads.sent.some((sent) => sent.uuid === uuid);
}

export type { PromptReads };
export { bodyOfPrompt, bodyOfRead, createPromptReads, isAwaitingRead, withPromptSent, withRead };
