/*
 * What the messaging world's agent program draws on its terminal, the way Claude Code draws it: its input line
 * in the input box the claude profile names, between two rules and after its prompt, with a numbered selector
 * under it while a modal shows, or a banner and no box while the program is still starting, with the selector
 * under the banner when it asks something before it draws its box.
 */

const HOME = "\u001b[H";
const ERASE_TO_LINE_END = "\u001b[K";
const ERASE_BELOW = "\u001b[J";
const BOX_WIDTH = 20;
/** Claude Code's input box, as its harness profile describes it: a rule above and below the prompt's row. */
const BOX_RULE = "─".repeat(BOX_WIDTH);
const BOX_PROMPT = "❯ ";
/** What the program shows while it starts, before its input box. */
const STARTING_BANNER = "starting the agent...";
/** The working line the claude profile reads as working, shown while the program runs a turn. */
const WORKING_LINE = "✻ Working… (1s)";
/** A numbered selector, which the pane gate holds a paste for because Enter would answer it. */
const SELECTOR = ["Do you want to proceed?", "❯ 1. Yes", "  2. No"];

const encoder = new TextEncoder();

/** What the program shows: its input line, and whether it is still starting or shows its modal. */
interface AgentView {
  readonly input: string;
  readonly isStarting: boolean;
  readonly isModalShown: boolean;
  readonly isWorkingShown: boolean;
}

function selectorLine(view: AgentView, line: string): string {
  if (view.isModalShown) {
    return line;
  }
  return "";
}

/**
 * The program's whole drawing. As a TUI does, it redraws only its own lines: the input box and the selector's
 * lines under it, each erased to its end, and the screen under them, so a line it no longer shows is left blank.
 */
export function agentFrame(view: AgentView): Uint8Array {
  const below = SELECTOR.map((line) => `\r\n${selectorLine(view, line)}${ERASE_TO_LINE_END}`);
  if (view.isStarting) {
    return encoder.encode(`${HOME}${STARTING_BANNER}${ERASE_TO_LINE_END}${below.join("")}${ERASE_BELOW}`);
  }
  const box = [BOX_RULE, `${BOX_PROMPT}${view.input}`, BOX_RULE].map((line) => `${line}${ERASE_TO_LINE_END}`);
  let working = "";
  if (view.isWorkingShown) {
    working = `${WORKING_LINE}${ERASE_TO_LINE_END}\r\n`;
  }
  return encoder.encode(`${HOME}${working}${box.join("\r\n")}${below.join("")}${ERASE_BELOW}`);
}
