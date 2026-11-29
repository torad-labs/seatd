import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { WORKSPACE_LIMITS } from "@seatd/protocol/workspace.types";
import { splitAtTerminator } from "../cli/command-tokens.policy.ts";
import { takeGlobalOptions } from "../cli/global-options.policy.ts";
import { extraHelpWordReason, helpExtraWordOf } from "../cli/help-topic.policy.ts";
import type { ColorChoice } from "../style/look.policy.ts";

interface WorkspaceCommand {
  readonly action: string;
  readonly operands: readonly string[];
  readonly flags: ReadonlyMap<string, string>;
  readonly argv: readonly string[];
  readonly root: string | undefined;
  readonly isJson: boolean;
  /** The `--color` choice: whether what a person reads is colored. */
  readonly color: ColorChoice;
  readonly isReadOnly: boolean;
}
const COUNTS: Readonly<Record<string, number>> = {
  list: 0,
  show: 1,
  create: 2,
  rename: 2,
  delete: 1,
  attach: 1,
  "window-new": 3,
  "window-launch": 3,
  "window-rename": 3,
  "window-close": 2,
  "pane-split": 3,
  "pane-launch": 3,
  "pane-resize": 3,
  "pane-close": 2,
  "layout-save": 2,
  "layout-restore": 2,
  "layout-delete": 2,
};
const FLAGS: Readonly<Record<string, readonly string[]>> = {
  create: ["--window"],
  attach: ["--window", "--pane"],
  "pane-split": ["--axis", "--ratio"],
  "pane-launch": ["--axis", "--ratio", "--cwd"],
  "window-launch": ["--cwd"],
};
const WORKSPACE_VALUE_OPTIONS: ReadonlySet<string> = new Set(Object.values(FLAGS).flat());
interface CommandWords {
  readonly operands: readonly string[];
  readonly flags: ReadonlyMap<string, string>;
  readonly isReadOnly: boolean;
}
function readWords(action: string, words: readonly string[]): Result<CommandWords, string> {
  const operands: string[] = [];
  const flags = new Map<string, string>();
  let isReadOnly = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (action === "attach" && word === "--read-only") {
      isReadOnly = true;
    } else if (word.startsWith("--")) {
      if (!(FLAGS[action]?.includes(word) && words[index + 1] !== undefined)) {
        return err(`unexpected or incomplete option ${word}`);
      }
      flags.set(word, words[index + 1] ?? "");
      index += 1;
    } else {
      operands.push(word);
    }
  }
  return ok({ operands, flags, isReadOnly });
}
function validateCommand(command: WorkspaceCommand): string | undefined {
  if (command.operands.length !== COUNTS[command.action]) {
    return `${command.action} needs ${COUNTS[command.action]} operands; see seatd workspace --help`;
  }
  const isLaunch = command.action === "pane-launch" || command.action === "window-launch";
  if (isLaunch && (command.argv.length === 0 || command.argv[0] === "")) {
    return "launch needs -- COMMAND [ARGUMENT ...]";
  }
  if (!isLaunch && command.argv.length > 0) {
    return `${command.action} does not accept command arguments`;
  }
  if (command.action === "attach" && command.isJson) {
    return "--json cannot be combined with an attached terminal";
  }
  const axis = command.flags.get("--axis");
  if (axis !== undefined && axis !== "horizontal" && axis !== "vertical") {
    return "--axis must be horizontal or vertical";
  }
  const ratio = command.flags.get("--ratio");
  if (
    ratio !== undefined &&
    !(Number(ratio) >= WORKSPACE_LIMITS.minRatio && Number(ratio) <= WORKSPACE_LIMITS.maxRatio)
  ) {
    return `--ratio must be between ${WORKSPACE_LIMITS.minRatio} and ${WORKSPACE_LIMITS.maxRatio}`;
  }
  return undefined;
}
/** How what the family prints is drawn: whether it goes to a script, and the `--color` choice. */
interface WorkspaceDrawing {
  readonly isJson: boolean;
  readonly color: ColorChoice;
}
/** A command line that asks for the workspace family's help. */
interface WorkspaceHelp extends WorkspaceDrawing {
  readonly isHelp: true;
}
interface WorkspaceCommandFailure extends WorkspaceDrawing {
  readonly reason: string;
}
function parseWorkspaceCommand(
  argv: readonly string[],
): Result<WorkspaceCommand | WorkspaceHelp | undefined, WorkspaceCommandFailure> {
  const split = splitAtTerminator(argv);
  const { head } = split;
  const commandArgv = split.tail ?? [];
  const taken = takeGlobalOptions(head, () => undefined);
  if (!(taken.rest[0] === "workspace" || (taken.rest[0] === "help" && taken.rest[1] === "workspace"))) {
    return ok(undefined);
  }
  const drawing: WorkspaceDrawing = { isJson: taken.isJson, color: taken.color };
  if (taken.failure !== undefined) {
    return err({ reason: taken.failure, ...drawing });
  }
  const extraHelpWord = helpExtraWordOf(taken.rest);
  if (extraHelpWord !== undefined) {
    return err({ reason: extraHelpWordReason(extraHelpWord), ...drawing });
  }
  if (taken.isHelp || taken.rest[0] === "help" || taken.rest.length === 1) {
    return ok({ isHelp: true, ...drawing });
  }
  const action = taken.rest[1] ?? "";
  if (!Object.hasOwn(COUNTS, action)) {
    return err({ reason: `unknown workspace action ${action}`, ...drawing });
  }
  const words = readWords(action, taken.rest.slice(2));
  if (!words.ok) {
    return err({ reason: words.error, ...drawing });
  }
  const command: WorkspaceCommand = {
    action,
    ...words.value,
    argv: commandArgv,
    root: taken.root,
    isJson: taken.isJson,
    color: taken.color,
  };
  const error = validateCommand(command);
  if (error !== undefined) {
    return err({ reason: error, ...drawing });
  }
  return ok(command);
}

export type { WorkspaceCommand, WorkspaceCommandFailure, WorkspaceHelp };
export { parseWorkspaceCommand, WORKSPACE_VALUE_OPTIONS };
