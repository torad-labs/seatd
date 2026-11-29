import type { ColorChoice, Look } from "../style/look.policy.ts";
import { looksFor, styledOutput } from "../style/styled-output.policy.ts";
import type { CliEnvironment, Output } from "./cli-environment.types.ts";
import { EXIT_CODE } from "./exit-codes.policy.ts";
import type { HelpFamilyName } from "./help-family.policy.ts";
import { helpCommandJson, helpFamilyJson, helpIndexJson } from "./help-json.policy.ts";
import { helpBlock } from "./help-pages.policy.ts";
import type { HelpPage } from "./help-topic.policy.ts";
import { familyHelpBlock } from "./help-view.policy.ts";
import { printOut } from "./report.service.ts";

/*
 * The help arm of `runSeatd`: prints the page a help line names, or the JSON index under `--json`,
 * and knows the one line the parser reports as usage that is really a help request: a bare `seatd`.
 * The workspace and inbox families print theirs through here too.
 */

/** Prints help's own envelope: the one command's entry, or the whole index for the other pages. */
function printHelpJson(page: HelpPage, output: Output): typeof EXIT_CODE.ok {
  if (page === undefined || page === "options") {
    output.out(JSON.stringify({ ok: true, command: "help", result: helpIndexJson() }));
    return EXIT_CODE.ok;
  }
  output.out(JSON.stringify({ ok: true, command: "help", result: helpCommandJson(page) }));
  return EXIT_CODE.ok;
}

/** Prints the help a parsed help line asks for, as text or as the JSON index, and returns exit 0. */
function printHelp(input: {
  readonly page: HelpPage;
  readonly isJson: boolean;
  readonly output: Output;
  readonly look: Look;
}): typeof EXIT_CODE.ok {
  if (input.isJson) {
    return printHelpJson(input.page, input.output);
  }
  for (const line of helpBlock(input.page, input.look)) {
    printOut(input.output, line);
  }
  return EXIT_CODE.ok;
}

/** The help a usage line turns out to ask for: a bare `seatd` (the parser's "missing command") gets the summary. */
function helpForUsageLine(input: {
  readonly reason: string;
  readonly isJson: boolean;
  readonly output: Output;
  readonly look: Look;
}): typeof EXIT_CODE.ok | undefined {
  if (input.reason === "missing command") {
    return printHelp({ page: undefined, isJson: input.isJson, output: input.output, look: input.look });
  }
  return undefined;
}

/**
 * `seatd help workspace`, `seatd inbox --help` and the like: the family's page, or under `--json` its
 * entry in help's own envelope, the same entry the index holds. Returns exit 0.
 */
function printFamilyHelp(input: {
  readonly family: HelpFamilyName;
  readonly drawing: { readonly isJson: boolean; readonly color: ColorChoice };
  readonly environment: CliEnvironment;
}): typeof EXIT_CODE.ok {
  const { family, drawing, environment } = input;
  if (drawing.isJson) {
    environment.output.out(JSON.stringify({ ok: true, command: "help", result: helpFamilyJson(family) }));
    return EXIT_CODE.ok;
  }
  const looks = looksFor(environment, drawing);
  const output = styledOutput(environment.output, looks);
  for (const line of familyHelpBlock(family, looks.out)) {
    printOut(output, line);
  }
  return EXIT_CODE.ok;
}

export { helpForUsageLine, printFamilyHelp, printHelp };
