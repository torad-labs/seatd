import type { Look } from "./look.policy.ts";

const UNICODE: Glyphs = Object.freeze({
  check: "✓",
  cross: "✗",
  ellipsis: "…",
  dot: "·",
  pointer: "▶",
  passed: "●",
  pending: "○",
  arrow: "→",
  frame: {
    topLeft: "╭",
    topRight: "╮",
    bottomLeft: "╰",
    bottomRight: "╯",
    horizontal: "─",
    vertical: "│",
  },
  tree: { branch: "├─ ", last: "└─ ", through: "│  ", none: "   " },
  activity: { working: "●", idle: "○", waiting: "◐", dead: "✗", unknown: "?" },
  bar: { full: "█", empty: "░", softCap: "╎", hardCap: "┃" },
  junctions: {
    "left right": "─",
    "up down": "│",
    "down right": "┌",
    "down left": "┐",
    "up right": "└",
    "up left": "┘",
    "up down right": "├",
    "up down left": "┤",
    "down left right": "┬",
    "up left right": "┴",
    "up down left right": "┼",
  },
  spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
});

const ASCII: Glyphs = Object.freeze({
  check: "+",
  cross: "x",
  ellipsis: "...",
  dot: "-",
  pointer: ">",
  passed: "*",
  pending: "o",
  arrow: "->",
  frame: {
    topLeft: "+",
    topRight: "+",
    bottomLeft: "+",
    bottomRight: "+",
    horizontal: "-",
    vertical: "|",
  },
  tree: { branch: "|- ", last: "`- ", through: "|  ", none: "   " },
  activity: { working: "*", idle: "o", waiting: "~", dead: "x", unknown: "?" },
  bar: { full: "#", empty: ".", softCap: ":", hardCap: "|" },
  junctions: {
    "left right": "-",
    "up down": "|",
    "down right": "+",
    "down left": "+",
    "up right": "+",
    "up left": "+",
    "up down right": "+",
    "up down left": "+",
    "down left right": "+",
    "up left right": "+",
    "up down left right": "+",
  },
  spinner: ["|", "/", "-", "\\"],
});

/** The characters a view is drawn with: marks, frames, trees, bars and the spinner. */
export interface Glyphs {
  readonly check: string;
  readonly cross: string;
  readonly ellipsis: string;
  /** Between two facts on one line. */
  readonly dot: string;
  /** Before the one a list marks, as the state a delivery is in. */
  readonly pointer: string;
  /** Before a step a list has passed, and one it has not reached. */
  readonly passed: string;
  readonly pending: string;
  readonly arrow: string;
  readonly frame: {
    readonly topLeft: string;
    readonly topRight: string;
    readonly bottomLeft: string;
    readonly bottomRight: string;
    readonly horizontal: string;
    readonly vertical: string;
  };
  readonly tree: {
    readonly branch: string;
    readonly last: string;
    readonly through: string;
    readonly none: string;
  };
  /** Before a seat's activity word: what it is doing, as `status` reports it. */
  readonly activity: Readonly<Record<"working" | "idle" | "waiting" | "dead" | "unknown", string>>;
  readonly bar: {
    readonly full: string;
    readonly empty: string;
    /** Where a cap falls inside a bar: the soft one, and the hard one. */
    readonly softCap: string;
    readonly hardCap: string;
  };
  /**
   * Where border lines meet in a diagram of boxes, keyed by the sides the lines leave the cell by, named in the
   * order up, down, left, right.
   */
  readonly junctions: Readonly<Record<string, string>>;
  /** The frames a spinner turns through while a command waits. */
  readonly spinner: readonly string[];
}

/** The glyphs the look draws with. */
export function glyphsOf(look: Look): Glyphs {
  if (look.isAscii) {
    return ASCII;
  }
  return UNICODE;
}
