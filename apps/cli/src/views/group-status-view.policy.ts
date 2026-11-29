import type { GroupSeat, GroupStatusResult } from "@seatd/protocol/verb-group";
import { type Field, fieldLines, headingLine } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { meterPieces } from "../style/meter.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line, Piece } from "../style/rich-line.types.ts";
import { stateWord } from "../style/state-tone.policy.ts";
import { type TreeNode, treeLines } from "../style/tree.policy.ts";
import { capsTable } from "./group-caps-view.policy.ts";
import { cpuTimeText, sizeText } from "./size-text.policy.ts";

/** How far a section's rows sit in under its heading. */
const ROW_INDENT = "  ";
/** Where a nested group's name goes on from its parent's: group `a-b` nests inside `a`. */
const NEST = "-";

/** A cap as a bar draws against it: the amount, or none where the group holds no cap. */
function capOf(amount: number | null): number | undefined {
  return amount ?? undefined;
}

/** A cap's figure, where the group holds the cap. */
function capFigure(amount: number | undefined, text: (amount: number) => string): string | undefined {
  if (amount === undefined) {
    return undefined;
  }
  return text(amount);
}

/** The figure a bar reads, and what it is out of: `5.2G of 8G max · high 6G`, or `no limit` beside it. */
function figurePieces(input: {
  readonly used: string;
  readonly soft: string | undefined;
  readonly hard: string | undefined;
  readonly look: Look;
}): Piece[] {
  const { used, soft, hard } = input;
  const { dot } = glyphsOf(input.look);
  if (hard !== undefined && soft !== undefined) {
    return [toned("accent", used), ` of ${hard} max `, toned("dim", dot), ` high ${soft}`];
  }
  if (hard !== undefined) {
    return [toned("accent", used), ` of ${hard} max`];
  }
  if (soft !== undefined) {
    return [toned("accent", used), ` of ${soft} high`];
  }
  return [toned("accent", used), "  ", toned("dim", "no limit")];
}

/** A row of what the slice uses: the bar against its caps, where it has one, then the figures. */
function meterRow(input: {
  readonly used: number;
  readonly soft: number | null;
  readonly hard: number | null;
  text(amount: number): string;
  readonly look: Look;
  /** How many cells the bar takes; the meter's own track where none is given. */
  readonly cells?: number | undefined;
}): Piece[] {
  const { used, look, text } = input;
  const soft = capOf(input.soft);
  const hard = capOf(input.hard);
  const bar = meterPieces({ used, soft, hard, look, cells: input.cells });
  const figures = figurePieces({
    used: text(used),
    soft: capFigure(soft, text),
    hard: capFigure(hard, text),
    look,
  });
  if (bar.length === 0) {
    return figures;
  }
  return [...bar, "  ", ...figures];
}

/**
 * The memory a group's slice uses, a bar against its memoryHigh and memoryMax and the figures beside it, as
 * `groupStatus` draws it and `top` beside each group's heading, there in the fewer `cells` its line has room for.
 */
function groupMemoryRow(
  result: GroupStatusResult,
  drawn: { readonly look: Look; readonly cells?: number },
): Piece[] {
  const { memoryHigh, memoryMax } = result.caps;
  return meterRow({
    used: result.memoryBytes,
    soft: memoryHigh,
    hard: memoryMax,
    text: sizeText,
    look: drawn.look,
    cells: drawn.cells,
  });
}

/** The slice's use: memory against memoryHigh and memoryMax, tasks against tasksMax, and CPU time by its parts. */
function usageFields(result: GroupStatusResult, look: Look): Field[] {
  const { caps } = result;
  const { dot } = glyphsOf(look);
  return [
    { label: "memory", value: groupMemoryRow(result, { look }) },
    {
      label: "tasks",
      value: meterRow({ used: result.tasks, soft: null, hard: caps.tasksMax, text: String, look }),
    },
    {
      label: "cpu",
      value: [
        `user ${cpuTimeText(result.cpuUserUsec)} `,
        toned("dim", dot),
        ` system ${cpuTimeText(result.cpuSystemUsec)}`,
      ],
    },
  ];
}

/** A seat's line in the tree: its name and scope, or, for a scope no seat of this daemon runs, whose it is. */
function seatNode(seat: GroupSeat): TreeNode {
  let who: Piece = toned("dim", "another daemon's");
  if (seat.seat !== undefined) {
    who = toned("name", seat.seat);
  }
  return { line: [who, "  ", toned("dim", seat.scope)], children: [] };
}

/** The group's node, holding its own seats first and then a node for each group nested in it. */
function groupNode(group: string, seats: readonly GroupSeat[]): TreeNode {
  const own = seats.filter((seat) => seat.group === group).map(seatNode);
  const nested = seats
    .map((seat) => seat.group)
    .filter((name) => name.startsWith(`${group}${NEST}`))
    .map((name) => `${group}${NEST}${name.slice(group.length + NEST.length).split(NEST)[0] ?? ""}`);
  const children = [...new Set(nested)].map((name) =>
    groupNode(
      name,
      seats.filter((seat) => seat.group === name || seat.group.startsWith(`${name}${NEST}`)),
    ),
  );
  const line: Line = [toned("heading", group)];
  return { line, children: [...own, ...children] };
}

/** The seats in the group's slice, as a tree by nested group. */
function seatLines(result: GroupStatusResult, look: Look): Block {
  if (result.seats.length === 0) {
    return [headingLine("seats"), [ROW_INDENT, toned("dim", "none")]];
  }
  return [
    headingLine("seats"),
    ...treeLines(groupNode(result.group, result.seats), { look, indent: ROW_INDENT }),
  ];
}

/**
 * `groupStatus`: the group, its slice and whether the slice is active; its memory and tasks as bars against their
 * caps and its CPU time by user and system; the six caps in a table; and its seats as a tree by nested group.
 */
export function groupStatusBlock(result: GroupStatusResult, look: Look): Block {
  const { dot } = glyphsOf(look);
  let state = "inactive";
  if (result.isActive) {
    state = "active";
  }
  const head: Line = [
    toned("name", result.group),
    ` ${dot} `,
    toned("accent", result.slice),
    ` ${dot} `,
    stateWord(state),
  ];
  return [
    head,
    ...fieldLines(usageFields(result, look), ROW_INDENT),
    ...capsTable(result.caps),
    ...seatLines(result, look),
  ];
}

export { groupMemoryRow };
