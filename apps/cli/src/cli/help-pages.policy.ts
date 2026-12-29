import { headingLine } from "../style/blocks.policy.ts";
import { padToCells, wrapToCells } from "../style/cells.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";
import { aliasesOf, canonicalNameOf } from "./command-alias.policy.ts";
import type { CommandName } from "./command-spec.policy.ts";
import {
  COMMAND_NOTES,
  HELP_FOOTER,
  PROGRAM_TAGLINE,
  SHORT_SUMMARIES,
  SIBLINGS_LINE,
} from "./help-content.policy.ts";
import { examplesOf, quickStartExamples } from "./help-examples.policy.ts";
import { exitCodesOf } from "./help-exit-codes.policy.ts";
import { type HelpFlag, helpFlagsOf, helpOperandsOf } from "./help-flags.policy.ts";
import { REQUEST_EXAMPLES } from "./help-requests.policy.ts";
import type { HelpPage } from "./help-topic.policy.ts";
import {
  closingLines,
  describedLines,
  hangingLines,
  optionsPanel,
  roomAfter,
  splitSynopsis,
  usageLines,
} from "./help-view.policy.ts";
import { HELP_GROUPS, PROGRAM_SYNOPSIS, usageLineOf } from "./usage.policy.ts";

/*
 * The three help pages: the one-screen summary `seatd` opens with, one page per command, and the
 * global-options page the command pages point at instead of repeating.
 */

const INDENT = "  ";

const PROGRAM_TOPICS = [
  ["run", "start a command, program.ts or plan.json"],
  ["build", "compile a program and write its plan and route map"],
  ["check", "verify a source or plan against an optional objective"],
  ["test", "simulate with recorded fixtures"],
  ["replay", "reconstruct a run without dispatch"],
  ["batch", "run a bounded worklist against one plan"],
  ["link", "attach a child or hand over its trigger"],
  ["tap", "grant, annotate or revoke an observation stream"],
  ["ps", "list seats and programs"],
  ["console", "open a private local program console"],
  ["inspect", "explain waits, ownership and missing evidence"],
  ["send", "message a seat"],
  ["choose", "view a menu or submit a selection"],
  ["events", "read or acknowledge changes"],
  ["cancel", "cancel a program by run ID"],
] as const;
const PROGRAM_WIDTH = Math.max(...PROGRAM_TOPICS.map(([name]) => Bun.stringWidth(name)));

/** One topic of the summary: its canonical name in the group's column, its one line beside it. */
function topicLines(input: {
  readonly name: string;
  readonly summary: string;
  readonly nameCells: number;
  readonly look: Look;
}): Block {
  const { name, summary, nameCells, look } = input;
  const column = INDENT.length + nameCells + 2;
  const [first = "", ...rest] = wrapToCells(summary, roomAfter(look, column));
  return [
    [INDENT, toned("name", padToCells(name, nameCells)), "  ", toned("dim", first)],
    ...rest.map((text): Line => [" ".repeat(column), toned("dim", text)]),
  ];
}

/**
 * The summary a bare `seatd` prints: what it is, a first shell seat in four lines, the commands used
 * most under a heading for their task, the sibling binaries, and where to read more.
 */
function summaryBlock(look: Look): Block {
  const primary = new Set([
    "start",
    "stop",
    "attach",
    "list",
    "status",
    "result",
    "top",
    "inbox",
    "sendMessage",
    "sendKey",
    "type",
    "interrupt",
    "workspace",
    "doctor",
    "version",
    "upgrade",
  ]);
  const groups = HELP_GROUPS.flatMap(([heading, topics]): Block => {
    const nameCells = Math.max(...topics.map((topic) => Bun.stringWidth(canonicalNameOf(topic))));
    return [
      headingLine(heading),
      ...topics
        .filter((topic) => primary.has(topic))
        .flatMap((topic) =>
          topicLines({ name: canonicalNameOf(topic), summary: SHORT_SUMMARIES[topic], nameCells, look }),
        ),
    ];
  });
  return [
    ...usageLines({ name: "", args: `<command> [arguments]  -  ${PROGRAM_TAGLINE}`, look }),
    headingLine("Programs"),
    ...PROGRAM_TOPICS.flatMap(([name, summary]) =>
      topicLines({ name, summary, nameCells: PROGRAM_WIDTH, look }),
    ),
    headingLine("First seat"),
    ...quickStartExamples().flatMap((example) =>
      hangingLines({ text: example.text, column: INDENT.length, look, isDim: false }),
    ),
    ...groups,
    ...hangingLines({ text: SIBLINGS_LINE, column: 0, look, isDim: false }),
    ...hangingLines({ text: HELP_FOOTER, column: 0, look, isDim: false }),
  ];
}

/** A flag's row label, as its synopsis writes it: the name, its value's place, dots when it repeats. */
function flagLabelOf(flag: HelpFlag): string {
  let label = flag.name;
  if (flag.valueName !== undefined) {
    label = `${label} ${flag.valueName}`;
  }
  if (flag.isRepeatable) {
    label = `${label}...`;
  }
  return label;
}

/** A titled described list, with its leading blank; nothing at all when the list is empty. */
function describedSection(input: {
  readonly title: string;
  readonly rows: readonly { readonly label: string; readonly description: string }[];
  readonly look: Look;
}): Block {
  if (input.rows.length === 0) {
    return [];
  }
  return [[""], headingLine(input.title), ...describedLines({ rows: input.rows, look: input.look })];
}

/** The note that keeps this command apart from the one it is confused with, when it has one. */
function noteLines(command: CommandName, look: Look): Block {
  const note = COMMAND_NOTES[command];
  if (note === undefined) {
    return [];
  }
  return [[""], ...hangingLines({ text: `Note: ${note}`, column: INDENT.length, look, isDim: false })];
}

/** For a command that reads JSON on stdin, a minimal request.json it accepts; nothing for any other. */
function requestLines(command: CommandName): Block {
  const request = REQUEST_EXAMPLES[command];
  if (request === undefined) {
    return [];
  }
  return [[""], headingLine("Request (request.json)"), [INDENT, JSON.stringify(request)]];
}

/**
 * One command's page: its synopsis under its canonical name, its aliases, what it does, its own
 * operands and flags each in a line, the exit codes that concern it, and three examples.
 */
function commandBlock(command: CommandName, look: Look): Block {
  const [synopsis, summary] = usageLineOf(command);
  const { name, args } = splitSynopsis(synopsis);
  const aliases = aliasesOf(command);
  let aliasText = "none";
  if (aliases.length > 0) {
    aliasText = aliases.join(", ");
  }
  const { dot } = glyphsOf(look);
  const codes = exitCodesOf(command)
    .map((entry) => `${entry.code} ${entry.label}`)
    .join(` ${dot} `);
  return [
    ...usageLines({ name, args, look }),
    [`Aliases: ${aliasText}`],
    [""],
    ...hangingLines({ text: summary, column: INDENT.length, look, isDim: false }),
    ...noteLines(command, look),
    ...requestLines(command),
    ...describedSection({ title: "Arguments", rows: helpOperandsOf(command), look }),
    ...describedSection({
      title: "Flags",
      rows: helpFlagsOf(command).map((flag) => ({ label: flagLabelOf(flag), description: flag.description })),
      look,
    }),
    [""],
    headingLine("Exit codes"),
    ...hangingLines({ text: codes, column: INDENT.length, look, isDim: false }),
    [""],
    headingLine("Examples"),
    ...examplesOf(command).map((example): Line => [INDENT, example.text]),
    [""],
    ["Global options: seatd help options"],
  ];
}

/** `seatd help options`: the options every command takes, where the daemon is found, the exit codes. */
function optionsBlock(look: Look): Block {
  return [
    ...usageLines({ name: "", args: PROGRAM_SYNOPSIS, look }),
    [""],
    ...optionsPanel(look),
    ...closingLines(look),
  ];
}

/** The page a help request names: the summary, the global options, or one command's page. */
function helpBlock(page: HelpPage, look: Look): Block {
  if (page === undefined) {
    return summaryBlock(look);
  }
  if (page === "options") {
    return optionsBlock(look);
  }
  return commandBlock(page, look);
}

export { helpBlock };
