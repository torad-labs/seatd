import { runAttach } from "../commands/attach.handler.ts";
import { doctorCommand, versionCommand } from "../commands/diagnostics.handler.ts";
import { stopCommand } from "../commands/lifecycle.handler.ts";
import { topCommand } from "../commands/top.handler.ts";
import { upgradeCommand } from "../commands/upgrade.handler.ts";
import { runInboxCli } from "../inbox/inbox-cli.service.ts";
import type { Looks } from "../style/look.policy.ts";
import { looksFor, styledOutput } from "../style/styled-output.policy.ts";
import { runWorkspaceCli } from "../workspace/workspace-cli.service.ts";
import type { CliEnvironment } from "./cli-environment.types.ts";
import {
  type CommandLine,
  type GlobalOptions,
  type ParsedCommand,
  parseCommandLine,
} from "./command-line.policy.ts";
import { runOnConnection } from "./connected-run.service.ts";
import { takeGlobalOptions } from "./global-options.policy.ts";
import { helpForUsageLine, printHelp } from "./help-run.service.ts";
import { legacyTmuxCommand } from "./legacy-tmux.adapter.ts";
import { runRemoteIfRequested } from "./remote-ssh.adapter.ts";
import type { ReportContext } from "./report.service.ts";
import { reportUsage } from "./usage-report.service.ts";
import { runWorkflowCli } from "./workflow-cli.adapter.ts";

/** What the command acts on, as its line named it: the seat, the group or the message, when it names one. */
function subjectOf(command: ParsedCommand): string | undefined {
  if (command.name === "subscribe") {
    if (command.target.kind === "seat") {
      return command.target.seat;
    }
    if (command.target.kind === "group") {
      return command.target.group;
    }
    return undefined;
  }
  if ("seat" in command) {
    return command.seat;
  }
  if ("request" in command && "seat" in command.request) {
    return command.request.seat;
  }
  if ("group" in command) {
    return command.group;
  }
  if ("messageId" in command) {
    return command.messageId;
  }
  return undefined;
}

async function runParsed(input: {
  readonly command: ParsedCommand;
  readonly options: GlobalOptions;
  readonly environment: CliEnvironment;
  readonly looks: Looks;
}): Promise<number> {
  const { command, options, environment, looks } = input;
  const report: ReportContext = {
    command: command.name,
    isJson: options.isJson,
    output: environment.output,
    looks,
    subject: subjectOf(command),
  };
  switch (command.name) {
    case "legacy":
      return await legacyTmuxCommand({ environment, report });
    case "doctor":
      return await doctorCommand({ env: environment.env, rootFlag: options.root, report });
    case "version":
      return await versionCommand({ environment, rootFlag: options.root, report });
    case "upgrade":
      return await upgradeCommand(command, { environment, rootFlag: options.root, report });
    case "attach":
      return await runAttach({
        seat: command.seat,
        attach: command.attach,
        environment,
        rootFlag: options.root,
      });
    case "stop":
      return await stopCommand(command, { report, environment, rootFlag: options.root });
    case "top":
      return await topCommand({
        command,
        environment,
        rootFlag: options.root,
        looks,
        isJson: options.isJson,
      });
    default:
      return await runOnConnection({ command, options, environment, report });
  }
}

/** The command families read their own lines; undefined when the line names none of them. */
async function runFamily(argv: readonly string[], environment: CliEnvironment): Promise<number | undefined> {
  const workflow = await runWorkflowCli(argv, environment);
  if (workflow !== undefined) {
    return workflow;
  }
  const workspace = await runWorkspaceCli({ argv, environment });
  if (workspace.isHandled) {
    return workspace.exitCode;
  }
  const inbox = await runInboxCli({ argv, environment });
  if (inbox.isHandled) {
    return inbox.exitCode;
  }
  return undefined;
}

/** A line the parser reports as usage: the help it turns out to ask for, else its refusal. */
function runUsageLine(input: {
  readonly line: Extract<CommandLine, { readonly kind: "usage" }>;
  readonly environment: CliEnvironment;
  readonly looks: Looks;
}): number {
  const { line, environment } = input;
  const { isJson } = line.options;
  const asHelp = helpForUsageLine({
    reason: line.reason,
    isJson,
    output: environment.output,
    look: input.looks.out,
  });
  if (asHelp !== undefined) {
    return asHelp;
  }
  return reportUsage({ command: line.command, reason: line.reason, isJson, environment });
}

/**
 * `seatd <command> [arguments]`: reads the line, runs the one command it names, and returns the exit
 * code. It prints what it must and throws nothing a bad line or a missing daemon could cause.
 */
export async function runSeatd(input: {
  readonly argv: readonly string[];
  readonly environment: CliEnvironment;
}): Promise<number> {
  const remote = await runRemoteIfRequested({ ...input, program: "seatd" });
  if (remote !== undefined) {
    return remote;
  }
  return await runSeatdHere(input);
}

/** Only options before the executable belong to seatd. The rest is literal argv. */
function programArguments(argv: readonly string[], cwd: string): readonly string[] {
  const prefix = takeGlobalOptions(argv, () => undefined, { isAtArgvEnd: false, shouldStopAtCommand: true });
  const [verb, ...args] = prefix.rest;
  if (prefix.failure || prefix.isHelp) {
    return argv;
  }
  const globals = argv.slice(0, argv.length - prefix.rest.length);
  if (verb === "ps" || verb === "send") {
    return [...globals, verb === "ps" ? "list" : "send-message", ...args];
  }
  if (verb !== "run") {
    return argv;
  }
  const flags: string[] = [];
  let id: string | undefined;
  while (args[0] === "--id" || args[0] === "--root" || args[0] === "--objective" || args[0] === "--json") {
    const key = args.shift();
    if (key === "--json") {
      flags.push(key);
      continue;
    }
    const value = args.shift();
    if (!key || !value || value.startsWith("--")) {
      return argv;
    }
    if (key === "--id") {
      id = value;
    } else {
      flags.push(key, value);
    }
  }
  const literal = args[0] === "--";
  if (literal) {
    args.shift();
  }
  const executable = args.shift();
  if (!executable || (!literal && (executable.startsWith("-") || /\.(?:ts|json|plan)$/u.test(executable)))) {
    return argv;
  }
  return [...globals, ...flags, "start", id ?? `run-${crypto.randomUUID().slice(0, 12)}`,
    "--provider", executable, "--work-dir", cwd, "--", ...args];
}

/**
 * Runs the line on this machine, never over SSH: for a line another command wrote, whose words (a seat's name, a
 * program's arguments) are values and must not be read as a choice of machine.
 */
export async function runSeatdHere(input: {
  readonly argv: readonly string[];
  readonly environment: CliEnvironment;
}): Promise<number> {
  const argv = programArguments(input.argv, input.environment.cwd);
  const family = await runFamily(argv, input.environment);
  if (family !== undefined) {
    return family;
  }
  const line = parseCommandLine({ argv, cwd: input.environment.cwd });
  const looks = looksFor(input.environment, line.options);
  // Everything `seatd` prints goes through here, and some of it is text a seat wrote.
  const environment: CliEnvironment = {
    ...input.environment,
    output: styledOutput(input.environment.output, looks),
  };
  switch (line.kind) {
    case "help":
      return printHelp({
        page: line.command,
        isJson: line.options.isJson,
        output: environment.output,
        look: looks.out,
      });
    case "usage":
      return runUsageLine({ line, environment, looks });
    case "run":
      return await runParsed({ command: line.command, options: line.options, environment, looks });
    default: {
      const unreachable: never = line;
      throw new Error(`a command line of a kind this build does not know: ${JSON.stringify(unreachable)}`);
    }
  }
}
