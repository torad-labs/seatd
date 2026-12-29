import { pieceIn } from "./paint.policy.ts";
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
  prompt: "good",
  waiting: "warn",
  queued: "warn",
  actuating: "warn",
  actuated: "warn",
  question: "warn",
  approval: "warn",
  menu: "warn",
  idle: "dim",
  inactive: "dim",
  unknown: "warn",
  exited: "bad",
  dead: "bad",
  failed: "bad",
  unverifiable: "bad",
  signal: "bad",
};

/** Text drawn in the tone of a state word, as a state's glyph is, or plain where the state has none. */
export function inStateTone(state: string, text: string): Piece {
  return pieceIn(STATE_TONES[state], text);
}

/** A state word in its tone, or plain where it has none. */
export function stateWord(state: string): Piece {
  return inStateTone(state, state);
}
