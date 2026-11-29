import { type Field, fieldLines, markLine } from "../style/blocks.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";

/** Where an action's facts sit: under its line, indented past the mark. */
const FACT_INDENT = "  ";

/**
 * What an action did, as a person reads it at a glance: one line with a check mark that says what was done
 * to what, and the facts the reply carries under it as aligned fields.
 */
export function actionBlock(input: {
  readonly look: Look;
  readonly text: Line;
  readonly fields?: readonly Field[];
}): Block {
  return [
    markLine({ look: input.look, isDone: true, text: input.text }),
    ...fieldLines(input.fields ?? [], FACT_INDENT),
  ];
}

/** A seat, a channel or a group's name, emphasized as every view emphasizes what it names. */
export function named(name: string): Line[number] {
  return toned("name", name);
}

/** A field whose value is plain text. */
export function textField(label: string, value: string): Field {
  return { label, value: [value] };
}

/** Whether a yes-or-no fact holds, in the tone of what it means: yes is good, no a warning. */
export function yesNoField(label: string, isYes: boolean): Field {
  if (isYes) {
    return { label, value: [toned("good", "yes")] };
  }
  return { label, value: [toned("warn", "no")] };
}
