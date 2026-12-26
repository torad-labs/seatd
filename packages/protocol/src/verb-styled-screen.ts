import type { JsonValue } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireString } from "./result-field-readers.ts";
import type { VerbShape as StyledScreenVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { parseSeatOnly, type SeatArguments } from "./verbs-seat-or-nothing.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly readStyledScreen: StyledScreenVerbShape<SeatArguments, StyledScreenResult>;
  }
}

const CAPABILITY_PLACE = 20;

/**
 * Offered when the daemon serves `readStyledScreen`: the seat's visible screen with each style run opened by
 * its SGR, as `tmux capture-pane -p -e` prints a pane, so a caller can tell dim text from typed text.
 */
export const STYLED_SCREEN_CAPABILITY = "styled-screen";

export interface StyledScreenResult {
  /** One line per grid row, trailing blanks trimmed, each run opened by an absolute SGR and the row ended by `ESC[0m`. */
  readonly text: string;
  /** The hash of the plain frame `readScreen` answers with, so the two can be compared. */
  readonly hash: string;
}

export function readStyledScreenResult(result: JsonValue): ParseResult<StyledScreenResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const text = requireString(shape.value, "text");
  if (!text.ok) {
    return text;
  }
  const hash = requireString(shape.value, "hash");
  if (!hash.ok) {
    return hash;
  }
  return ok({ text: text.value, hash: hash.value });
}

/** Ordinary, as `readScreen` is: the host and roles read any seat, a seat its own. */
export const READ_STYLED_SCREEN_VERB: VerbSpec<SeatArguments, StyledScreenResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: STYLED_SCREEN_CAPABILITY,
  addedCapabilities: [{ capability: STYLED_SCREEN_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseSeatOnly,
  readResult: readStyledScreenResult,
};
