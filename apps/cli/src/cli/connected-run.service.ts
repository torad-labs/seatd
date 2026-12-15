import { CLI_VARIABLE } from "@seatd/client/fleet-root";
import { placeRoot } from "@seatd/client/root-finder";
import { readVariable } from "@seatd/protocol/variable-names";
import { answerCommand } from "../commands/answer.handler.ts";
import { runAttach } from "../commands/attach.handler.ts";
import { attemptLeasesCommand } from "../commands/attempt-leases.handler.ts";
import { bypassOnFirstLaunchCommand } from "../commands/first-launch-bypass.handler.ts";
import { fleetCommand } from "../commands/fleet.handler.ts";
import { groupSetCommand, groupStatusCommand } from "../commands/groups.handler.ts";
import {
  interruptCommand,
  sendKeyCommand,
  sendKeysCommand,
  typeCommand,
} from "../commands/keyboard.handler.ts";
import {
  declareCommand,
  recoverCommand,
  restartCommand,
  resumeCommand,
  startCommand,
  undeclareCommand,
} from "../commands/lifecycle.handler.ts";
import { deliveryStatusCommand, sendMessageCommand } from "../commands/messaging.handler.ts";
import { renameCommand } from "../commands/rename.handler.ts";
import { resizeCommand } from "../commands/resize.handler.ts";
import { screenStateCommand } from "../commands/screen-state.handler.ts";
import { sessionIdentityCommand } from "../commands/session-identity.handler.ts";
import { setModelCommand } from "../commands/set-model.handler.ts";
import { submitDraftCommand } from "../commands/submit-draft.handler.ts";
import { subscribeCommand } from "../commands/subscribe.handler.ts";
import { taskSignalsCommand } from "../commands/task-signals.handler.ts";
import { terminalToolsCommand } from "../commands/terminal-tools.handler.ts";
import type { CliEnvironment } from "./cli-environment.types.ts";
import type { CommandContext } from "./command-context.types.ts";
import type { GlobalOptions, ParsedCommand } from "./command-line.policy.ts";
import { EXIT_CODE, rootFailureOf } from "./exit-codes.policy.ts";
import { connectToDaemon } from "./fleet-connection.adapter.ts";
import { isInspectionCommand, runInspection } from "./inspection-run.service.ts";
import { type ReportContext, reportFailure } from "./report.service.ts";

/** Commands that run themselves, opening a connection of their own when they need one. */
type OwnConnection = "attach" | "doctor" | "version" | "upgrade" | "legacy" | "top" | "stop";
type ConnectedContext = CommandContext & { readonly root: string };
type ConnectedCommand = Exclude<ParsedCommand, { readonly name: OwnConnection }>;

/** Preserve the caller's environment; the daemon strips its own authority and denied keys. */
function callerEnvironment(environment: CliEnvironment): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(environment.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function runLaunch(
  command: Extract<ConnectedCommand, { readonly name: "declare" | "start" }>,
  context: CommandContext,
): Promise<number> {
  const env = command.request.env ?? callerEnvironment(context.environment);
  if (command.name === "declare") {
    return declareCommand({ ...command, request: { ...command.request, env } }, context);
  }
  return startCommand({ ...command, request: { ...command.request, env } }, context);
}

function runKeyboard(
  command: Extract<
    ConnectedCommand,
    { readonly name: "sendKey" | "sendKeys" | "type" | "interrupt" | "submitDraft" }
  >,
  context: CommandContext,
): Promise<number> {
  if (command.name === "submitDraft") {
    return submitDraftCommand(command, context);
  }
  if (command.name === "sendKey") {
    return sendKeyCommand(command, context);
  }
  if (command.name === "sendKeys") {
    return sendKeysCommand(command, context);
  }
  if (command.name === "type") {
    return typeCommand(command, context);
  }
  return interruptCommand(command, context);
}

function runLifecycle(
  command: Extract<ConnectedCommand, { readonly name: "undeclare" | "resume" | "restart" | "recover" }>,
  context: CommandContext,
): Promise<number> {
  switch (command.name) {
    case "undeclare":
      return undeclareCommand(command, context);
    case "resume":
      return resumeCommand(command, context);
    case "restart":
      return restartCommand(command, context);
    default:
      return recoverCommand(context);
  }
}

/** The terminal, session identity and optional extension commands. */
function runTerminalTools(
  command: Extract<
    ConnectedCommand,
    {
      readonly name:
        | "spawn"
        | "respawn"
        | "logOutput"
        | "waitFor"
        | "signalChannel"
        | "subscribe"
        | "taskSignals"
        | "attemptLeases"
        | "fleet"
        | "screenState"
        | "sessionInspect"
        | "sessionBind"
        | "sessionClear";
    }
  >,
  context: ConnectedContext,
): Promise<number> {
  switch (command.name) {
    case "subscribe":
      return subscribeCommand(command, context);
    case "attemptLeases":
      return attemptLeasesCommand(command, context);
    case "fleet":
      return fleetCommand(command, context);
    case "taskSignals":
      return taskSignalsCommand(command, context);
    case "screenState":
      return screenStateCommand(command, context);
    case "sessionInspect":
    case "sessionBind":
    case "sessionClear":
      return sessionIdentityCommand(command, context);
    default:
      return terminalToolsCommand(command, context);
  }
}

function runGroups(
  command: Extract<ConnectedCommand, { readonly name: "groupSet" | "groupStatus" }>,
  context: CommandContext,
): Promise<number> {
  if (command.name === "groupSet") {
    return groupSetCommand(command, context);
  }
  return groupStatusCommand(command, context);
}

function unknownConnected(command: never): never {
  throw new Error(`a command this build does not know reached the dispatcher: ${JSON.stringify(command)}`);
}

/** Runs one connected command. The switch is exhaustive, so a new command cannot be forgotten. */
function runConnected(command: ConnectedCommand, context: ConnectedContext): Promise<number> {
  if (isInspectionCommand(command)) {
    return runInspection(command, context);
  }
  switch (command.name) {
    case "declare":
    case "start":
      return runLaunch(command, context);
    case "undeclare":
    case "resume":
    case "restart":
    case "recover":
      return runLifecycle(command, context);
    case "bypassOnFirstLaunch":
      return bypassOnFirstLaunchCommand(command, context);
    case "spawn":
    case "respawn":
    case "logOutput":
    case "waitFor":
    case "signalChannel":
    case "subscribe":
    case "taskSignals":
    case "attemptLeases":
    case "fleet":
    case "screenState":
    case "sessionInspect":
    case "sessionBind":
    case "sessionClear":
      return runTerminalTools(command, context);
    case "sendMessage":
      return sendMessageCommand(command, context);
    case "deliveryStatus":
      return deliveryStatusCommand(command, context);
    case "sendKey":
    case "sendKeys":
    case "type":
    case "interrupt":
    case "submitDraft":
      return runKeyboard(command, context);
    case "groupSet":
    case "groupStatus":
      return runGroups(command, context);
    case "rename":
      return renameCommand(command, context);
    case "setModel":
      return setModelCommand(command, context);
    case "answer":
      return answerCommand(command, context);
    case "resize":
      return resizeCommand(command, context);
    default:
      return unknownConnected(command);
  }
}

// A blank seat token normally counts as unset. Fleet must not turn it into a host assignment.
function hasBlankSeatToken(env: CliEnvironment["env"]): boolean {
  const { current, former } = CLI_VARIABLE.seatToken;
  return [current, ...former].some((name) => env[name]?.trim() === "");
}

// Even an empty or conflicting credential alias must prevent fallback to the host token.
function hasNonHostCredential(env: CliEnvironment["env"]): boolean {
  return [CLI_VARIABLE.attachToken, CLI_VARIABLE.seatToken].some(({ current, former }) =>
    [current, ...former].some((key) => env[key] !== undefined),
  );
}

const REFUSAL = {
  attemptLeases: "attempt leases require the local host",
  taskSignals: "task signals require the local host",
  fleet: "fleet requires local host or seat credentials",
} as const;
type CredentialRefusal = (typeof REFUSAL)[keyof typeof REFUSAL];

function credentialRefusal(
  command: ConnectedCommand,
  env: CliEnvironment["env"],
): CredentialRefusal | undefined {
  if (command.name === "attemptLeases" && hasNonHostCredential(env)) {
    return REFUSAL.attemptLeases;
  }
  if (command.name === "taskSignals" || command.name === "fleet") {
    // Neither spend a one-shot attach token nor mistake its holder for the owner.
    const attach = readVariable(env, CLI_VARIABLE.attachToken);
    const isFleet = command.name === "fleet";
    if (!attach.ok || attach.value !== undefined || (isFleet && hasBlankSeatToken(env))) {
      return REFUSAL[command.name];
    }
  }
  return undefined;
}

/** Opens the connection, runs the command on it, and closes it whatever happens. */
async function runOnConnection(input: {
  readonly command: ConnectedCommand;
  readonly options: GlobalOptions;
  readonly environment: CliEnvironment;
  readonly report: ReportContext;
}): Promise<number> {
  const { command, options, environment, report } = input;
  const refusal = credentialRefusal(command, environment.env);
  if (refusal !== undefined) {
    return reportFailure(report, {
      failure: { error: "PRINCIPAL_DENIED", reason: refusal, exitCode: EXIT_CODE.refused },
    });
  }
  // Pin the initial root so a following watch reconnects to the same fleet.
  const root = await placeRoot({ env: environment.env, rootFlag: options.root });
  if (!root.ok) {
    return reportFailure(report, { failure: rootFailureOf(root.error) });
  }
  const connected = await connectToDaemon({ env: environment.env, rootFlag: root.value });
  if (!connected.ok) {
    return reportFailure(report, { failure: connected.error });
  }
  const client = connected.value;
  try {
    const code = await runConnected(command, { client, report, environment, root: root.value });
    if (command.name !== "start" || command.attach === undefined || code !== EXIT_CODE.ok) {
      return code;
    }
    // `start --attach`: the seat is up, so hand the terminal over on a connection of attach's own.
    client.close();
    return await runAttach({
      seat: command.request.seat,
      attach: command.attach,
      environment,
      rootFlag: options.root,
    });
  } finally {
    client.close();
  }
}

export type { ConnectedCommand };
export { runOnConnection };
