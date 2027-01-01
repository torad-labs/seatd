import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The scene for an attempt at a reply that `agy` throws away: its own records as it wrote them on November 29,
 * November 30 and December 3, 2026 (a reply step marked failed or left empty, the note that it tries again, the
 * reply that stood), a session to read them in, and what Desktop was then told and given.
 */

const ATTEMPT_STEP = 6;
const RETRY_NOTE_STEP = 7;
const REPLY_STEP = 8;

/** A reply step as `agy` writes it, with the fields the case gives it. */
function replyStep(
  stepIndex: number,
  status: string,
  fields: readonly (readonly [string, string])[],
): JsonRecord {
  return wireObject([
    ["step_index", stepIndex],
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["status", status],
    ["model", "gemini-4-neon-high"],
    ...fields,
  ]);
}

/** `agy`'s note that an attempt or a model call failed; it writes one before each new try, and before giving up. */
function note(stepIndex: number, error: string): JsonRecord {
  return wireObject([
    ["step_index", stepIndex],
    ["source", "SYSTEM"],
    ["type", "ERROR_MESSAGE"],
    ["status", "DONE"],
    ["error", error],
  ]);
}

const ATTEMPT = "one\ntwo\nthree";
const FILTERED = "response was blocked by content safety filters: The generated content was filtered.";
const BLOCKED = replyStep(ATTEMPT_STEP, "ERROR", [
  ["error", FILTERED],
  ["content", ATTEMPT],
]);

const TOO_LONG = replyStep(ATTEMPT_STEP, "ERROR", [
  ["error", "response exceeded the output token limit"],
  ["thinking", "Listing every file in full."],
]);
const EMPTY = replyStep(ATTEMPT_STEP, "DONE", []);
const TRIES_AGAIN = note(RETRY_NOTE_STEP, "A response attempt was discarded.\nRetries remaining: 3");

const STOOD = "One\nTwo\nThree";
const REPLY_THAT_STOOD = replyStep(REPLY_STEP, "DONE", [["content", STOOD]]);

export {
  ATTEMPT,
  ATTEMPT_STEP,
  BLOCKED,
  EMPTY,
  note,
  REPLY_STEP,
  REPLY_THAT_STOOD,
  RETRY_NOTE_STEP,
  replyStep,
  STOOD,
  TOO_LONG,
  TRIES_AGAIN,
};
