import type { Piece, Tone } from "./rich-line.types.ts";

/**
 * The tone of a state word, wherever a view shows one: green for what runs and works, yellow for what
 * waits, dim for what is idle, red for what has ended or failed. A word this table does not know is
 * drawn plain.
 */
const STATE_TONES: Readonly<Record<string, Tone>> = {
  running: "good",
  working: "good",
  live: "good",
  active: "good",
  confirmed: "good",
  owned: "good",
  ok: "good",
  prompt: "good",
  waiting: "warn",
  queued: "warn",
  actuating: "warn",
  actuated: "warn",
  question: "warn",
  approval: "warn",
  menu: "warn",
  skipped: "warn",
  idle: "dim",
  inactive: "dim",
  unknown: "warn",
  exited: "bad",
  dead: "bad",
  failed: "bad",
  fail: "bad",
  unverifiable: "bad",
  signal: "bad",
  gone: "bad",
};

/** Text drawn in the tone of a state word, as a state's glyph is, or plain where the state has none. */
export function inStateTone(state: string, text: string): Piece {
  const tone = STATE_TONES[state];
  if (tone === undefined) {
    return text;
  }
  return { text, tone };
}

/** A state word in its tone, or plain where it has none. */
export function stateWord(state: string): Piece {
  return inStateTone(state, state);
}
