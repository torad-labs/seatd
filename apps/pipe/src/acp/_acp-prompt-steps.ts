import type { JsonRecord } from "./acp.types.ts";

/* A prompt's text block, and the step `agy` writes when it reads a prompt, for the tests of `acp-prompt-reads.policy.ts`. */

const OPEN = "<USER_REQUEST>";
const CLOSE = "</USER_REQUEST>";
const NOTE_OPEN = "<ADDITIONAL_METADATA>";
const NOTE = `${NOTE_OPEN}\nThe current local time is: 2026-11-27T10:00:00-06:00.\n</ADDITIONAL_METADATA>`;

interface Step {
  readonly content: string | undefined;
  readonly isTruncated: boolean;
}

function text(words: string): JsonRecord {
  return { type: "text", text: words };
}

/** The step `agy` writes when it reads a prompt whose text is `body`. */
function stepOf(body: string): Step {
  return { content: `${OPEN}\n${body}\n${CLOSE}\n${NOTE}`, isTruncated: false };
}

export type { Step };
export { CLOSE, NOTE_OPEN, OPEN, stepOf, text };
