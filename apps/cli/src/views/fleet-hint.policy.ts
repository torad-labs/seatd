import { displayArgument } from "../cli/help-examples.policy.ts";
import { cellSafe } from "../style/cells.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import type { Line, TonedText } from "../style/rich-line.types.ts";

interface Hint extends TonedText {
  readonly isCommand: true;
}

export function hint(text: string): Hint {
  return { text, tone: "accent", isCommand: true };
}

// Don't truncate a command or substitute the default daemon for a root that
// cannot be faithfully represented on one terminal line.
export function scoped(line: Line, root: string | undefined): Line | string {
  if (root === undefined || !line.some((piece) => typeof piece !== "string" && "isCommand" in piece)) {
    return line;
  }
  if (root !== cellSafe(root)) {
    return "  Command omitted: root cannot be displayed on one line.";
  }
  return `${plainText(line)} --root ${displayArgument(root)}`;
}
