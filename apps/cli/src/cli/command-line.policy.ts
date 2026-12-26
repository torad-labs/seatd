import type { DeclareRequest } from "@seatd/client/seatd-client";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import type { ColorChoice } from "../style/look.policy.ts";
import { type AttemptLeasesCommand, buildAttemptLeases } from "./attempt-leases-command.policy.ts";
import { buildCapture, type CaptureCommand } from "./capture-command.policy.ts";
import { resolveCommandName } from "./command-alias.policy.ts";
import { buildDeclare, groupCapsOf } from "./command-requests.policy.ts";
import { COMMAND_SPECS, type CommandName, type CommandSpec, isCommandName } from "./command-spec.policy.ts";
import { type CommandTokens, operandAt, splitAtTerminator, tokenize } from "./command-tokens.policy.ts";
import { buildDoneCommand, type DoneCommand, type ResultCommand } from "./done-command.policy.ts";
import { buildFleet, type FleetCommand } from "./fleet-command.policy.ts";
import { takeGlobalOptions } from "./global-options.policy.ts";
import { commandHelpRefusal, type HelpPage, helpPageOf } from "./help-topic.policy.ts";
import { buildIsolate, type IsolateCommand } from "./isolate-command.policy.ts";
import { buildKeyboardCommand, type KeyboardCommand } from "./keyboard-command.policy.ts";
import { buildPipeControlCommand, type PipeControlCommand } from "./pipe-control-command.policy.ts";
import { buildReading, isReadingName, type ReadingCommand } from "./reading-commands.policy.ts";
import { buildResize, type ResizeCommand } from "./resize-command.policy.ts";
import type { ScreenStateCommand } from "./screen-state-command.policy.ts";
import type { SeatProcessCheckCommand } from "./seat-process-check-command.policy.ts";
import { buildSeatQuery } from "./seat-query-command.policy.ts";
import { buildSendMessageCommand, type SendMessageCommand } from "./send-message-command.policy.ts";
import {
  buildSessionIdentityCommand,
  type SessionIdentityCommand,
} from "./session-identity-command.policy.ts";
import type { SignalCommand } from "./signal-command.policy.ts";
import { type AttachChoice, attachChoiceOf, buildStart, type StartCommand } from "./start-command.policy.ts";
import { buildStop, type StopCommand } from "./stop-command.policy.ts";
import { buildSubscribe, type SubscribeCommand } from "./subscribe-command.policy.ts";
import { buildTaskSignals, type TaskSignalsCommand } from "./task-signals-command.policy.ts";
import {
  buildTerminalTool,
  isTerminalToolName,
  type TerminalToolInvocation,
} from "./terminal-tools-command.policy.ts";
import { buildUpgrade, type UpgradeCommand } from "./upgrade-command.policy.ts";
import { buildWaitCommand, type WaitCommand } from "./wait-command.policy.ts";

const BARE_COMMANDS = ["recover", "respawn", "legacy", "whoami", "doctor", "version"] as const;
type BareName = (typeof BARE_COMMANDS)[number];
function isBareCommand(name: CommandName): name is BareName {
  const names: readonly string[] = BARE_COMMANDS;
  return names.includes(name);
}
function messageSpecOf(word: string): CommandSpec | undefined {
  const name = resolveCommandName(word);
  if (isCommandName(name) && COMMAND_SPECS[name].isVariadic) {
    return COMMAND_SPECS[name];
  }
  return undefined;
}
function buildToolOrWait(
  name: "spawn" | "logOutput" | "waitFor" | "signalChannel" | "wait",
  tokens: CommandTokens,
  cwd: string,
): Result<ParsedCommand, string> {
  if (name === "wait") {
    return buildWaitCommand(tokens);
  }
  return buildTerminalTool(name, tokens, cwd);
}
type SeatTargetedName =
  | "undeclare"
  | "resume"
  | "restart"
  | "attach"
  | "status"
  | "seatInfo"
  | "readStyledScreen"
  | "readScreen"
  | "interrupt"
  | "submitDraft";
function buildSeatTargeted(name: SeatTargetedName, tokens: CommandTokens): ParsedCommand {
  const seat = operandAt(tokens, 0);
  if (name === "resume" || name === "restart") {
    return { name, seat, sessionId: tokens.values.get("--session") };
  }
  if (name === "attach") {
    return { name, seat, attach: attachChoiceOf(tokens) };
  }
  if (name === "readScreen") {
    return { name, seat, sinceHash: tokens.values.get("--since") };
  }
  if (name === "submitDraft") {
    return { name, seat, draft: tokens.values.get("--draft") };
  }
  return { name, seat };
}
type BuiltName = Exclude<
  CommandName,
  BareName | ReadingCommand["name"] | "rename" | "resize" | "fleet" | "subscribe"
>;
/** The commands one live pipe seat takes: a model, an effort, or an answer to its question. */
function isPipeControlName(name: BuiltName): name is "setModel" | "setEffort" | "answer" {
  return name === "setModel" || name === "setEffort" || name === "answer";
}

function buildCommand(name: BuiltName, tokens: CommandTokens, cwd: string): Result<ParsedCommand, string> {
  if (isTerminalToolName(name) || name === "wait") {
    return buildToolOrWait(name, tokens, cwd);
  }
  if (isPipeControlName(name)) {
    return buildPipeControlCommand(name, tokens);
  }
  const first = operandAt(tokens, 0);
  switch (name) {
    case "isolate":
      return buildIsolate(tokens);
    case "attemptLeases":
      return buildAttemptLeases(tokens);
    case "taskSignals":
      return buildTaskSignals(tokens);
    case "declare":
      return buildDeclare(tokens, cwd);
    case "start":
      return buildStart(tokens, cwd);
    case "stop":
      return ok(buildStop(tokens));
    case "signal":
    case "screenState":
    case "seatProcessCheck":
      return buildSeatQuery(name, tokens);
    case "sessionInspect":
    case "sessionBind":
    case "sessionClear":
      return ok(buildSessionIdentityCommand(name, tokens));
    case "deliveryStatus":
    case "withdrawMessage":
      return ok({ name, messageId: first });
    case "bypassOnFirstLaunch":
      return ok({ name, sessionId: first });
    case "sendMessage":
      return buildSendMessageCommand(tokens);
    case "done":
    case "result":
      return buildDoneCommand(name, tokens, cwd);
    case "capture":
      return buildCapture(tokens);
    case "groupSet":
      return ok({ name, group: first, caps: groupCapsOf(tokens) });
    case "groupStatus":
      return ok({ name, group: first });
    case "sendKey":
    case "sendKeys":
    case "type":
      return buildKeyboardCommand(name, tokens);
    case "upgrade":
      return buildUpgrade(tokens);
    default:
      return ok(buildSeatTargeted(name, tokens));
  }
}
function usageOf(options: GlobalOptions, command: CommandName | undefined, reason: string): CommandLine {
  return { kind: "usage", options, command, reason };
}
function commandLineOf(input: {
  readonly options: GlobalOptions;
  readonly name: CommandName;
  readonly words: readonly string[];
  readonly tail: readonly string[] | undefined;
  readonly cwd: string;
}): CommandLine {
  const { options, name } = input;
  const tokens = tokenize({ words: input.words, spec: COMMAND_SPECS[name], tail: input.tail });
  if (!tokens.ok) {
    return usageOf(options, name, tokens.error);
  }
  let built: Result<ParsedCommand, string>;
  if (isReadingName(name)) {
    built = buildReading(name, tokens.value);
  } else if (isBareCommand(name)) {
    built = ok({ name });
  } else if (name === "fleet") {
    built = buildFleet(tokens.value);
  } else if (name === "rename") {
    built = ok({ name, seat: operandAt(tokens.value, 0), to: operandAt(tokens.value, 1) });
  } else if (name === "resize") {
    built = buildResize(tokens.value);
  } else if (name === "subscribe") {
    built = buildSubscribe(tokens.value);
  } else {
    built = buildCommand(name, tokens.value, input.cwd);
  }
  if (!built.ok) {
    return usageOf(options, name, built.error);
  }
  const command = built.value;
  if (command.name === "attemptLeases" && command.isJsonl && options.isJson) {
    return usageOf(options, name, "--jsonl cannot be combined with --json");
  }
  const isInteractive =
    command.name === "attach" || (command.name === "start" && command.attach !== undefined);
  if (isInteractive && options.isJson) {
    return usageOf(options, name, "--json cannot be combined with an attached terminal");
  }
  return { kind: "run", options, command };
}
/** Options every command takes, wherever they sit on the line. */
interface GlobalOptions {
  readonly isJson: boolean;
  readonly root: string | undefined;
  /** Whether output is colored: by the stream, always, or never. */
  readonly color: ColorChoice;
}
type ParsedCommand =
  | { readonly name: "declare"; readonly request: DeclareRequest }
  | { readonly name: "undeclare"; readonly seat: string }
  | { readonly name: "rename"; readonly seat: string; readonly to: string }
  | FleetCommand
  | IsolateCommand
  | AttemptLeasesCommand
  | TaskSignalsCommand
  | PipeControlCommand
  | ResizeCommand
  | StartCommand
  | StopCommand
  | { readonly name: "resume"; readonly seat: string; readonly sessionId: string | undefined }
  | { readonly name: "restart"; readonly seat: string; readonly sessionId: string | undefined }
  | { readonly name: "bypassOnFirstLaunch"; readonly sessionId: string }
  | { readonly name: "recover" }
  | { readonly name: "legacy" }
  | TerminalToolInvocation
  | ReadingCommand
  | { readonly name: "attach"; readonly seat: string; readonly attach: AttachChoice }
  | SendMessageCommand
  | DoneCommand
  | ResultCommand
  | { readonly name: "deliveryStatus"; readonly messageId: string }
  | { readonly name: "withdrawMessage"; readonly messageId: string }
  | { readonly name: "status"; readonly seat: string }
  | { readonly name: "seatInfo"; readonly seat: string }
  | ScreenStateCommand
  | SeatProcessCheckCommand
  | { readonly name: "readStyledScreen"; readonly seat: string }
  | SessionIdentityCommand
  | { readonly name: "readScreen"; readonly seat: string; readonly sinceHash: string | undefined }
  | CaptureCommand
  | SubscribeCommand
  | WaitCommand
  | KeyboardCommand
  | { readonly name: "interrupt"; readonly seat: string }
  | SignalCommand
  /** Without `draft`, a look that presses nothing; with it, a press on the text whose id a look returned. */
  | { readonly name: "submitDraft"; readonly seat: string; readonly draft: string | undefined }
  | { readonly name: "groupSet"; readonly group: string; readonly caps: Readonly<Record<string, string>> }
  | { readonly name: "groupStatus"; readonly group: string }
  | { readonly name: "whoami" }
  | { readonly name: "doctor" }
  | { readonly name: "version" }
  | UpgradeCommand;
type CommandOf<Name extends ParsedCommand["name"]> = Extract<ParsedCommand, { readonly name: Name }>;
type CommandLine =
  | { readonly kind: "run"; readonly options: GlobalOptions; readonly command: ParsedCommand }
  | { readonly kind: "help"; readonly options: GlobalOptions; readonly command: HelpPage }
  | {
      readonly kind: "usage";
      readonly options: GlobalOptions;
      readonly command: CommandName | undefined;
      readonly reason: string;
    };
function parseCommandLine(input: { readonly argv: readonly string[]; readonly cwd: string }): CommandLine {
  const { head, tail } = splitAtTerminator(input.argv);
  const taken = takeGlobalOptions(head, messageSpecOf, { isAtArgvEnd: tail === undefined });
  const options: GlobalOptions = { isJson: taken.isJson, root: taken.root, color: taken.color };
  if (taken.failure !== undefined) {
    return usageOf(options, undefined, taken.failure);
  }
  const [word, ...words] = taken.rest;
  if (word === undefined) {
    if (taken.isHelp) {
      return { kind: "help", options, command: undefined };
    }
    return usageOf(options, undefined, "missing command");
  }
  if (word === "help") {
    const page = helpPageOf(words);
    if (!page.ok) {
      return usageOf(options, undefined, page.error);
    }
    return { kind: "help", options, command: page.value };
  }
  const name = resolveCommandName(word);
  if (!isCommandName(name)) {
    return usageOf(options, undefined, `unknown command ${word}`);
  }
  if (taken.isHelp) {
    const refusal = commandHelpRefusal({ name, words, tail });
    if (refusal !== undefined) {
      return usageOf(options, name, refusal);
    }
    return { kind: "help", options, command: name };
  }
  return commandLineOf({ options, name, words, tail, cwd: input.cwd });
}

export type { CommandName } from "./command-spec.policy.ts";
export type { CommandLine, CommandOf, GlobalOptions, ParsedCommand };
export { parseCommandLine };
