import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { CLI_VERSION } from "./cli-version.ts";
import { aliasesOf, canonicalNameOf } from "./command-alias.policy.ts";
import { COMMAND_SPECS, type CommandName, isCommandName } from "./command-spec.policy.ts";
import { EXIT_CODE_MEANINGS } from "./exit-code-meanings.policy.ts";
import { EXIT_CODE } from "./exit-codes.policy.ts";
import { groupOf, SHORT_SUMMARIES, SIBLING_BINARIES, stdoutKindOf } from "./help-content.policy.ts";
import { examplesOf } from "./help-examples.policy.ts";
import { type HelpFamilyName, helpFamilyOf } from "./help-family.policy.ts";
import { helpFlagsOf, helpOperandsOf } from "./help-flags.policy.ts";
import { requestExampleOf } from "./help-requests.policy.ts";
import { splitSynopsis } from "./help-view.policy.ts";
import { GENERAL_OPTIONS, usageLineOf } from "./usage.policy.ts";

/*
 * `seatd help --json`: the machine-readable index of the same help a person reads, generated from
 * COMMAND_SPECS, the usage data and the workspace and inbox families' tables, so it cannot drift
 * from the parsers or the printed pages.
 */

/** The workspace and inbox families, which the index lists after the commands. */
const HELP_FAMILY_NAMES: readonly HelpFamilyName[] = ["workspace", "inbox"];

function examplesJson(topic: CommandName | HelpFamilyName): JsonValue {
  return examplesOf(topic).map((example): JsonObject => ({ argv: [...example.argv], text: example.text }));
}

/**
 * The global flags as scripts meet them, read out of the printed options list. A label that gives two
 * spellings, `-h, --help`, is split: the long one is the `name`, one argv word, and the others are its
 * `aliases`.
 */
function globalsJson(): JsonValue {
  return GENERAL_OPTIONS.map(([option, summary]): JsonObject => {
    const cut = option.indexOf(" <");
    let label = option;
    if (cut >= 0) {
      label = option.slice(0, cut);
    }
    const spellings = label.split(", ");
    const name = spellings.find((spelling) => spelling.startsWith("--")) ?? label;
    const aliases = spellings.filter((spelling) => spelling !== name);
    return { name, aliases, value: cut >= 0, description: summary };
  });
}

/** The exit codes of `seatd <command>`, each with its name in EXIT_CODE and what it means. */
function exitCodesJson(): JsonValue {
  const meanings = new Map(EXIT_CODE_MEANINGS.map(([code, meaning]) => [code, meaning]));
  return Object.entries(EXIT_CODE).map(
    ([name, code]): JsonObject => ({
      code,
      name,
      meaning: meanings.get(String(code)) ?? "",
    }),
  );
}

/** A stdin command's minimal request, as `requestExample`; nothing for a command that reads none. */
function requestJson(command: CommandName): JsonObject {
  const request = requestExampleOf(command);
  if (request === undefined) {
    return {};
  }
  return { requestExample: request };
}

/** One command's entry in the index: its names, words, operands, flags, output form and examples. */
function helpCommandJson(command: CommandName): JsonObject {
  const [synopsis] = usageLineOf(command);
  return {
    name: canonicalNameOf(command),
    aliases: [...aliasesOf(command)],
    internalName: command,
    group: groupOf(command),
    summary: SHORT_SUMMARIES[command],
    synopsis,
    operands: helpOperandsOf(command).map(
      (operand): JsonObject => ({ name: operand.label, description: operand.description }),
    ),
    flags: helpFlagsOf(command).map(
      (flag): JsonObject => ({
        name: flag.name,
        value: flag.valueName !== undefined,
        description: flag.description,
      }),
    ),
    stdout: stdoutKindOf(command),
    ...requestJson(command),
    examples: examplesJson(command),
  };
}

/** A family's entry in the index: its names, words, each action as its page lists it, and examples. */
function helpFamilyJson(family: HelpFamilyName): JsonObject {
  const { usage, actions, notes } = helpFamilyOf(family);
  return {
    name: family,
    aliases: [],
    internalName: family,
    group: groupOf(family),
    summary: SHORT_SUMMARIES[family],
    synopsis: usage[0],
    actions: actions.map(
      ([synopsis, summary]): JsonObject => ({ name: splitSynopsis(synopsis).name, synopsis, summary }),
    ),
    notes: [...notes],
    examples: examplesJson(family),
  };
}

/** The whole index: globals, exit codes, the sibling binaries, every command in spec order, then the families. */
function helpIndexJson(): JsonObject {
  return {
    schemaVersion: 1,
    cliVersion: CLI_VERSION,
    globals: globalsJson(),
    exitCodes: exitCodesJson(),
    binaries: SIBLING_BINARIES.map(([name, role]): JsonObject => ({ name, role })),
    commands: [
      ...Object.keys(COMMAND_SPECS).filter(isCommandName).map(helpCommandJson),
      ...HELP_FAMILY_NAMES.map(helpFamilyJson),
    ],
  };
}

export { helpCommandJson, helpFamilyJson, helpIndexJson };
