import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * Body extraction and mode-aware matching for `agy` transcript `USER_INPUT` steps (`acp-prompt-reads.policy.ts`).
 * In `plan` mode, `agy` prepends `/plan ` inside `<USER_REQUEST>` for every `USER_INPUT` step; outside `plan` mode,
 * `/plan ` is only matched when the sent prompt literally begins with it.
 */

const OPEN = "<USER_REQUEST>\n";
const CLOSE = "\n</USER_REQUEST>";
/** What follows the prompt's text when `agy` adds its own note, which it does to nearly every step. */
const CLOSE_BEFORE_NOTE = `${CLOSE}\n<ADDITIONAL_METADATA>\n`;
/** Prefix `agy` prepends inside `<USER_REQUEST>` for every `USER_INPUT` step written in `plan` mode. */
const PLAN_PREFIX = "/plan ";

/** A prompt text given to this `agy`, with whether `plan` mode was active when it was sent. */
interface OwnPrompt {
  readonly body: string;
  readonly isPlanMode?: boolean | undefined;
}

/** A prompt given to `agy` whose read has not been matched. */
interface SentPrompt {
  readonly uuid: string;
  /** The text `agy` writes when it reads the prompt: every text block, joined with nothing between them. */
  readonly body: string;
  /** The messages given with `uuid` in the one prompt, after it (`takeHeldBehind`): its read is theirs too. */
  readonly joined: readonly string[];
  /** Whether `plan` mode was active when this prompt was given to `agy`. */
  readonly isPlanMode?: boolean | undefined;
}

interface ReadMatchOptions {
  readonly isPlanMode?: boolean | undefined;
  readonly lost?: readonly SentPrompt[] | undefined;
}

function ownBodyOf(entry: string | OwnPrompt): string {
  if (typeof entry === "string") {
    return entry;
  }
  return entry.body;
}

function ownIsPlan(entry: string | OwnPrompt, isPlanMode: boolean): boolean {
  return isPlanMode || (typeof entry !== "string" && entry.isPlanMode === true);
}

/** Whether a read's full body matches `sentBody`, directly or (in plan mode) with `agy`'s `/plan ` prefix. */
function matchesReadBody(sentBody: string, readBody: string, isPlanMode = false): boolean {
  if (readBody === sentBody) {
    return true;
  }
  return isPlanMode && readBody === `${PLAN_PREFIX}${sentBody}`;
}

/** True when `cut` is a non-empty prefix of `agy`'s plan-mode `/plan ` prefix, carrying no prompt-body bytes. */
function isPlanPrefixCut(cut: string): boolean {
  return cut.length > 0 && PLAN_PREFIX.startsWith(cut);
}

/** Whether a cut read's prefix matches `sentBody`, directly or (in plan mode) with `agy`'s `/plan ` prefix. */
function matchesCutBody(sentBody: string, cut: string, isPlanMode = false): boolean {
  if (cut === "" || (isPlanMode && isPlanPrefixCut(cut))) {
    return false;
  }
  if (sentBody.startsWith(cut)) {
    return true;
  }
  return (
    isPlanMode &&
    cut.startsWith(PLAN_PREFIX) &&
    cut.length > PLAN_PREFIX.length &&
    sentBody.startsWith(cut.slice(PLAN_PREFIX.length))
  );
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

/** True when an unread copy from a prior launch competes with a plan-prefixed match for `body`. */
function hasCompetingLostPrefix(
  match: SentPrompt,
  body: string,
  options: ReadMatchOptions | undefined,
): boolean {
  const lost = options?.lost;
  if (lost === undefined || lost.length === 0) {
    return false;
  }
  const isPlan = options?.isPlanMode === true;
  return lost.some(
    (copy) =>
      copy.uuid !== match.uuid &&
      (match.body !== body || copy.body !== body) &&
      matchesReadBody(copy.body, body, isPlan || copy.isPlanMode === true),
  );
}

export type { OwnPrompt, ReadMatchOptions, SentPrompt };
export {
  bodyOfPrompt,
  bodyOfRead,
  cutBodyOfRead,
  hasCompetingLostPrefix,
  isPlanPrefixCut,
  matchesCutBody,
  matchesReadBody,
  ownBodyOf,
  ownIsPlan,
};
