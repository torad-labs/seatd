import { stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";

/*
 * What `agy` is told besides the person's words, as system messages its `PreInvocation` hook adds. `agy` cuts one such
 * message at about 49,000 bytes, so a longer text goes in parts. Its own summary of a compacted conversation lists
 * every user message again and is cut at the same size, so nothing seatd has to say is ever sent as the user's.
 *
 * The session's instructions stay in the conversation until `agy` compacts it, also for a later process that goes on
 * with it. So they are given in passages, each known by a mark, and only the passages the conversation does not hold
 * are given; the last message of each giving names every mark that holds from then on.
 */

const MAX_PART_BYTES = 40_000;
const BRIEF_TITLE = "Session instructions from Claude Desktop";
const IN_FORCE = "Passages in force:";
const COMPACTED = "CHECKPOINT";
const HEADING = /^(?=#{2,3} )/mu;
const MARK_RADIX = 36;
const encoder = new TextEncoder();

interface Passage {
  readonly mark: string;
  readonly text: string;
}

/** `text` in pieces of at most `MAX_PART_BYTES`, each ending with a line, or with a character of a longer line. */
function partsOf(text: string): readonly string[] {
  const piece = new Uint8Array(MAX_PART_BYTES);
  const parts: string[] = [];
  let start = 0;
  do {
    const { read } = encoder.encodeInto(text.slice(start, start + MAX_PART_BYTES), piece);
    let end = start + read;
    const line = text.lastIndexOf("\n", end - 1) + 1;
    if (end < text.length && line > start) {
      end = line;
    }
    parts.push(text.slice(start, end));
    start = end;
  } while (start < text.length);
  return parts;
}

function systemStep(heading: string, text: string): JsonRecord {
  return { systemMessage: { systemMessage: `[${heading}]\n${text}` } };
}

/** The instructions as passages: one for each heading, and more for one longer than a message holds. */
function passagesOf(brief: string): readonly Passage[] {
  return brief
    .split(HEADING)
    .flatMap(partsOf)
    .filter((text) => text.trim().length > 0)
    .map((text) => ({ mark: Bun.hash(text).toString(MARK_RADIX), text }));
}

/** Gives the passages of `brief` that the conversation, which holds those marked `held`, does not have. */
function instructionStepsOf(brief: readonly Passage[], held: ReadonlySet<string>): readonly JsonRecord[] {
  const messages: string[] = [];
  let message = "";
  for (const { mark, text } of brief) {
    if (!held.has(mark)) {
      const passage = `<passage ${mark}>\n${text.trimEnd()}\n</passage>\n`;
      if (message !== "" && encoder.encode(message + passage).byteLength > MAX_PART_BYTES) {
        messages.push(message);
        message = "";
      }
      message += passage;
    }
  }
  const marks = brief.map((passage) => passage.mark).join(" ");
  messages.push(`${message}${IN_FORCE} ${marks}\nAn earlier passage not named here no longer holds.`);
  return messages.map((text) => systemStep(BRIEF_TITLE, text));
}

/** The marks a message of the conversation says are in force; nothing for a message that gives no instructions. */
function marksInForce(message: string): readonly string[] | undefined {
  const at = message.lastIndexOf(`\n${IN_FORCE} `);
  if (at < 0 || !message.includes(`[${BRIEF_TITLE}]`)) {
    return undefined;
  }
  const [line = ""] = message.slice(at + IN_FORCE.length + 2).split("\n");
  return line.split(" ");
}

/** The marks in force at the end of AGY's record of the chat, which a compaction leaves none of. */
function marksHeldIn(rows: readonly JsonRecord[]): ReadonlySet<string> {
  let held: readonly string[] = [];
  for (const row of rows) {
    if (row.type === COMPACTED) {
      held = [];
    } else if (row.type === "SYSTEM_MESSAGE") {
      held = marksInForce(stringField(row, "content") ?? "") ?? held;
    }
  }
  return new Set(held.filter((mark) => mark !== ""));
}

/** What AGY is to be told for its chat to hold the whole of `brief` and nothing it no longer says. */
function contextSteps(brief: string | undefined, rows: readonly JsonRecord[]): readonly JsonRecord[] {
  const passages = passagesOf(brief ?? "");
  const held = marksHeldIn(rows);
  const marks = new Set(passages.map(({ mark }) => mark));
  if (marks.size === held.size && passages.every(({ mark }) => held.has(mark))) {
    return [];
  }
  return instructionStepsOf(passages, held);
}

export { contextSteps };
