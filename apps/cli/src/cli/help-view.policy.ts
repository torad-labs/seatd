import { frameRoom, headingLine, panel } from "../style/blocks.policy.ts";
import { padToCells, wrapToCells } from "../style/cells.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";
import { EXIT_CODE_MEANINGS } from "./exit-code-meanings.policy.ts";
import { examplesOf } from "./help-examples.policy.ts";
import { type HelpFamilyName, helpFamilyOf } from "./help-family.policy.ts";
import { GENERAL_OPTIONS, HELP_NOTES } from "./usage.policy.ts";

/*
 * The shared drawing of every help page: how a synopsis, a wrapped paragraph, an aligned row and
 * the options panel are laid out. The pages themselves are in help-pages.policy.ts; the command
 * families keep the older full page, drawn here from the same pieces.
 */

/** The cells an exit code and the gap after it take, before what the code means. */
const EXIT_CODE_CELLS = 3;

/** Where a command's name starts on its line, under its heading. */
const NAME_INDENT = "  ";

/** The fewest cells wrapped text is given, however narrow the terminal, so a word is never split per letter. */
const NARROWEST_COLUMN = 16;

/** The name and the arguments of a synopsis, which starts with the name. */
function splitSynopsis(synopsis: string): { readonly name: string; readonly args: string } {
  const space = synopsis.indexOf(" ");
  if (space < 0) {
    return { name: synopsis, args: "" };
  }
  return { name: synopsis.slice(0, space), args: synopsis.slice(space + 1) };
}

/** The cells a column of text beginning at `column` may take, or undefined where nothing wraps it. */
function roomAfter(look: Look, column: number): number | undefined {
  if (look.width === undefined) {
    return undefined;
  }
  return Math.max(NARROWEST_COLUMN, look.width - column);
}

/** Text wrapped into a column beginning at `column`, each line indented to it. */
function hangingLines(input: {
  readonly text: string;
  readonly column: number;
  readonly look: Look;
  readonly isDim: boolean;
}): Block {
  const indent = " ".repeat(input.column);
  return wrapToCells(input.text, roomAfter(input.look, input.column)).map((text): Line => {
    if (input.isDim) {
      return [indent, toned("dim", text)];
    }
    return [indent, text];
  });
}

/** The widest name among the synopses, so their arguments line up beside them. */
function nameCellsOf(synopses: readonly string[]): number {
  return Math.max(...synopses.map((synopsis) => Bun.stringWidth(splitSynopsis(synopsis).name)));
}

/**
 * One entry in a list of commands or actions: its name and arguments in aligned columns, what it does beneath
 * the arguments. `nameCells` is the widest name in the list.
 */
function entryLines(input: {
  readonly entry: readonly [synopsis: string, summary: string];
  readonly nameCells: number;
  readonly look: Look;
}): Block {
  const { entry, nameCells, look } = input;
  const [synopsis, summary] = entry;
  const { name, args } = splitSynopsis(synopsis);
  const column = NAME_INDENT.length + nameCells + 2;
  if (args === "") {
    return [
      [NAME_INDENT, toned("name", name)],
      ...hangingLines({ text: summary, column, look, isDim: true }),
    ];
  }
  const [first = "", ...rest] = wrapToCells(args, roomAfter(look, column));
  return [
    [NAME_INDENT, toned("name", padToCells(name, nameCells)), "  ", first],
    ...rest.map((text): Line => [" ".repeat(column), text]),
    ...hangingLines({ text: summary, column, look, isDim: true }),
  ];
}

/** A row of a described list: an operand or a flag, and its one line of meaning. */
interface DescribedRow {
  readonly label: string;
  readonly description: string;
}

/** Rows whose labels line up in one column, each description wrapped beneath its first line. */
function describedLines(input: { readonly rows: readonly DescribedRow[]; readonly look: Look }): Block {
  const { rows, look } = input;
  const labelCells = Math.max(...rows.map((row) => Bun.stringWidth(row.label)));
  const column = NAME_INDENT.length + labelCells + 2;
  return rows.flatMap((row): Block => {
    const [first = "", ...rest] = wrapToCells(row.description, roomAfter(look, column));
    return [
      [NAME_INDENT, toned("name", padToCells(row.label, labelCells)), "  ", first],
      ...rest.map((text): Line => [" ".repeat(column), text]),
    ];
  });
}

/** The options every command takes, in a panel. */
function optionsPanel(look: Look): Block {
  const labelCells = Math.max(...GENERAL_OPTIONS.map(([option]) => option.length));
  const room = frameRoom(look);
  let summaryRoom: number | undefined;
  if (room !== undefined) {
    summaryRoom = Math.max(NARROWEST_COLUMN, room - labelCells - 2);
  }
  const body = GENERAL_OPTIONS.flatMap(([option, summary]): Block => {
    const [first = "", ...rest] = wrapToCells(summary, summaryRoom);
    return [
      [toned("name", padToCells(option, labelCells)), "  ", first],
      ...rest.map((text): Line => [" ".repeat(labelCells + 2), text]),
    ];
  });
  return panel({ title: [toned("heading", "Options for every command")], body, look });
}

/** Where the daemon is found, and the exit codes, after the options. */
function closingLines(look: Look): Block {
  const notes = HELP_NOTES.flatMap(
    (note): Block => [[""], ...hangingLines({ text: note, column: 0, look, isDim: false })],
  );
  const column = NAME_INDENT.length + EXIT_CODE_CELLS;
  const codes = EXIT_CODE_MEANINGS.flatMap(([code, meaning]): Block => {
    const [first, ...rest] = hangingLines({ text: meaning, column, look, isDim: false });
    return [[NAME_INDENT, toned("accent", code), "  ", ...(first ?? []).slice(1)], ...rest];
  });
  return [...notes, [""], headingLine("Exit codes"), ...codes];
}

/** The usage line: `usage: seatd` and the synopsis, wrapped beneath itself where the terminal is narrow. */
function usageLines(input: { readonly name: string; readonly args: string; readonly look: Look }): Block {
  const lead = "usage: seatd ";
  const [first = "", ...rest] = wrapToCells(
    `${input.name} ${input.args}`.trim(),
    roomAfter(input.look, lead.length),
  );
  let head: Line = [toned("heading", lead), first];
  if (input.name !== "" && first.startsWith(input.name)) {
    head = [toned("heading", lead), toned("name", input.name), first.slice(input.name.length)];
  }
  return [head, ...rest.map((text): Line => [" ".repeat(lead.length), text])];
}

/**
 * `seatd help workspace`, `seatd workspace --help` and other families: the family's usage, each
 * action with its synopsis aligned and what it does, the notes that hold for every action, three
 * examples, then the common options and exit codes where those apply.
 */
function familyHelpBlock(family: HelpFamilyName, look: Look): Block {
  const { usage, actions, notes } = helpFamilyOf(family);
  const { name, args } = splitSynopsis(usage[0]);
  const nameCells = nameCellsOf(actions.map(([synopsis]) => synopsis));
  const page: Block = [
    ...usageLines({ name, args, look }),
    [""],
    headingLine("Actions"),
    ...actions.flatMap((entry) => entryLines({ entry, nameCells, look })),
    [""],
    ...notes.flatMap((note) => hangingLines({ text: note, column: 0, look, isDim: false })),
    [""],
    headingLine("Examples"),
    ...examplesOf(family).flatMap((example) =>
      hangingLines({ text: example.text, column: NAME_INDENT.length, look, isDim: false }),
    ),
  ];
  // The workflow client owns its options, JSON output and exit codes; they are in its notes above.
  if (family === "workflow") {
    return page;
  }
  return [...page, [""], ...optionsPanel(look), ...closingLines(look)];
}

export type { DescribedRow };
export {
  closingLines,
  describedLines,
  familyHelpBlock,
  hangingLines,
  optionsPanel,
  roomAfter,
  splitSynopsis,
  usageLines,
};
