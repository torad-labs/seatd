import type { GroupCaps, GroupSetResult } from "@seatd/protocol/verb-group";
import { headingLine, markLine, tableLines } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, TonedText } from "../style/rich-line.types.ts";
import { countText } from "./count-text.policy.ts";
import { sizeText } from "./size-text.policy.ts";

/** How far a section's rows sit in under its heading. */
const ROW_INDENT = "  ";

type CapName = keyof GroupCaps;

/** A cap's amount as a person reads it: memory in human sizes, the CPU quota in percent, `none` where unset. */
function capTextOf(name: string, amount: number | null | undefined): string {
  if (amount === null) {
    return "none";
  }
  if (amount === undefined) {
    return "unknown";
  }
  if (name === "memoryHigh" || name === "memoryMax") {
    return sizeText(amount);
  }
  if (name === "cpuQuota") {
    return `${amount}%`;
  }
  return String(amount);
}

/** A cap's amount in its tone: dim where the slice holds none. */
function capPiece(name: string, amount: number | null | undefined): TonedText {
  const text = capTextOf(name, amount);
  if (amount === null || amount === undefined) {
    return toned("dim", text);
  }
  return toned("accent", text);
}

/** The caps a group's slice holds, in a table under its heading, each cap's amount or none. */
export function capsTable(caps: GroupCaps): Block {
  const rows = Object.entries(caps).map(([name, amount]) => [toned("label", name), capPiece(name, amount)]);
  return [headingLine("caps"), ...tableLines({ rows, indent: ROW_INDENT })];
}

/**
 * `groupSet`: a check mark and what was set where, then each cap it was asked to change with its amount before the
 * call and after it. `before` is undefined where the caps could not be read first.
 */
export function groupSetBlock(input: {
  readonly result: GroupSetResult;
  readonly asked: readonly string[];
  readonly before: GroupCaps | undefined;
  readonly look: Look;
}): Block {
  const { result, before, look } = input;
  const names = Object.keys(result.caps).filter((name): name is CapName => input.asked.includes(name));
  const count = countText(names.length, "cap");
  const head = markLine({
    look,
    isDone: true,
    text: [toned("name", result.group), `: set ${count} on `, toned("accent", result.slice)],
  });
  const { arrow } = glyphsOf(look);
  const rows = names.map((name) => [
    toned("label", name),
    capPiece(name, before?.[name]),
    toned("dim", arrow),
    capPiece(name, result.caps[name]),
  ]);
  return [head, ...tableLines({ rows, indent: ROW_INDENT })];
}
