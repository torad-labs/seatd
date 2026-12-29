import type { SeatdClient } from "@seatd/client/seatd-client";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { messageOf } from "@seatd/protocol/thrown-error";
import { readVariable } from "@seatd/protocol/variable-names";
import { createProcessEndAdapter } from "../adapters/process-end/process-end.adapter.ts";
import { createTtyAdapter, type TtyPort } from "../adapters/tty/tty.adapter.ts";
import type { CliEnvironment, Output } from "../cli/cli-environment.types.ts";
import { type CliFailure, EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { connectToDaemon } from "../cli/fleet-connection.adapter.ts";
import { printFamilyHelp } from "../cli/help-run.service.ts";
import { familyHelpBlock } from "../cli/help-view.policy.ts";
import { printErr, printOut } from "../cli/report.service.ts";
import { terminalSafeOutput } from "../cli/terminal-safe.policy.ts";
import { installTerminalGuard } from "../commands/attach.handler.ts";
import { resolveDetachPrefix } from "../session/detach-gate.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { looksFor, styledOutput } from "../style/styled-output.policy.ts";
import {
  parseWorkspaceCommand,
  type WorkspaceCommand,
  type WorkspaceCommandFailure,
} from "./workspace-command.policy.ts";
import { workspaceHumanBlock } from "./workspace-human.service.ts";
import { findWorkspace, runWorkspaceOperation } from "./workspace-operations.service.ts";
import { workspaceRefusalBlock } from "./workspace-report.policy.ts";
import { runWorkspaceSession } from "./workspace-session.service.ts";
import { initialSelection } from "./workspace-view.policy.ts";

async function attachWorkspace(input: {
  readonly command: WorkspaceCommand;
  readonly client: SeatdClient;
  readonly environment: CliEnvironment;
  readonly tty: TtyPort;
  open(): Promise<SeatdClient>;
}): Promise<void> {
  const { command, client, environment, tty } = input;
  const workspace = await findWorkspace(client, command.operands[0] ?? "");
  const selection = initialSelection(workspace, {
    windowId: command.flags.get("--window"),
    paneId: command.flags.get("--pane"),
  });
  const setting = readVariable(environment.env, SEATD_VARIABLE.attachPrefix);
  if (!setting.ok) {
    throw new Error("detach prefix environment settings disagree");
  }
  const removeGuard = installTerminalGuard({
    seat: `workspace ${workspace.name}`,
    tty,
    output: environment.output,
    processEnd: createProcessEndAdapter(),
  });
  try {
    await runWorkspaceSession({
      workspace,
      client,
      tty,
      environment,
      prefix: resolveDetachPrefix(setting.value?.value),
      isReadOnly: command.isReadOnly,
      windowId: selection.windowId,
      paneId: selection.paneId,
      open: input.open,
    });
  } finally {
    removeGuard();
  }
  environment.output.err(`workspace ${workspace.name}: detached; programs keep running`);
}
/** Prints what the action answered: the reply's one JSON line under `--json`, and otherwise what a person reads. */
async function printResult(input: {
  readonly command: WorkspaceCommand;
  readonly result: JsonValue;
  readonly client: SeatdClient;
  readonly output: Output;
  readonly look: Look;
}): Promise<void> {
  const { command, result, output } = input;
  if (command.isJson) {
    output.out(JSON.stringify({ ok: true, command: "workspace", action: command.action, result }));
    return;
  }
  for (const line of await workspaceHumanBlock(input)) {
    printOut(output, line);
  }
}

/** Prints why the action was refused: the refusal's JSON line under `--json`, and otherwise a cross on stderr. */
function printRefusal(input: {
  readonly command: WorkspaceCommand;
  readonly error: unknown;
  readonly output: Output;
  readonly look: Look;
}): void {
  const { command, error, output, look } = input;
  const failure = { exitCode: EXIT_CODE.refused, error: "REFUSED", reason: messageOf(error) };
  printFailure({ command, failure, output, look });
}

/**
 * Prints a refusal. Workspace's `--json` code is always `REFUSED`, as it always was; when no daemon could be reached,
 * `cause` names why (`NO_TOKEN`, `UNREACHABLE`, …) and `hint` the next step. Returns its exit code.
 */
function printFailure(input: {
  readonly command: WorkspaceCommand;
  readonly failure: CliFailure;
  readonly output: Output;
  readonly look: Look;
}): number {
  const { command, failure, output, look } = input;
  if (command.isJson) {
    const wire: Record<string, string | boolean> = {
      ok: false,
      command: "workspace",
      action: command.action,
      error: "REFUSED",
      reason: failure.reason,
    };
    if (failure.error !== "REFUSED") {
      wire.cause = failure.error;
    }
    if (failure.hint !== undefined) {
      wire.hint = failure.hint;
    }
    output.out(JSON.stringify(wire));
    return failure.exitCode;
  }
  for (const line of workspaceRefusalBlock({ command, failure, look })) {
    printErr(output, line);
  }
  return failure.exitCode;
}
/** A workspace command line that cannot be read: why, and the family's help, on stderr; exits as a bad invocation. */
function printUsageFailure(environment: CliEnvironment, failure: WorkspaceCommandFailure): number {
  const looks = looksFor(environment, failure);
  const output = styledOutput(environment.output, looks);
  output.err(`seatd workspace: ${failure.reason}`);
  if (failure.isJson) {
    output.out(JSON.stringify({ ok: false, command: "workspace", error: "USAGE", reason: failure.reason }));
  }
  for (const line of familyHelpBlock("workspace", looks.err)) {
    printErr(output, line);
  }
  return EXIT_CODE.usage;
}
interface WorkspaceCliResult {
  readonly isHandled: boolean;
  readonly exitCode: number;
}
/** Runs one parsed workspace action on a connection of its own, closed whatever happens. */
async function runWorkspaceAction(input: {
  readonly command: WorkspaceCommand;
  readonly environment: CliEnvironment;
  readonly tty: TtyPort | undefined;
}): Promise<number> {
  const { command } = input;
  const environment = { ...input.environment, output: terminalSafeOutput(input.environment.output) };
  const looks = looksFor(input.environment, command);
  const styled = styledOutput(input.environment.output, looks);
  const open = async (): Promise<SeatdClient> => {
    const connected = await connectToDaemon({ env: environment.env, rootFlag: command.root });
    if (!connected.ok) {
      throw new Error(`${connected.error.error}: ${connected.error.reason}`);
    }
    return connected.value;
  };
  const first = await connectToDaemon({ env: environment.env, rootFlag: command.root });
  if (!first.ok) {
    return printFailure({ command, failure: first.error, output: styled, look: looks.err });
  }
  const client: SeatdClient = first.value;
  try {
    if (command.action === "attach") {
      await attachWorkspace({ command, client, environment, tty: input.tty ?? createTtyAdapter(), open });
      return EXIT_CODE.ok;
    }
    const result = await runWorkspaceOperation({ command, client, environment });
    await printResult({ command, result, client, output: styled, look: looks.out });
    return EXIT_CODE.ok;
  } catch (error) {
    printRefusal({ command, error, output: styled, look: looks.err });
    return EXIT_CODE.refused;
  } finally {
    client.close();
  }
}

/** Legacy commands remain unhandled; workspace argv after -- is never reparsed. */
async function runWorkspaceCli(input: {
  readonly argv: readonly string[];
  readonly environment: CliEnvironment;
  readonly tty?: TtyPort;
}): Promise<WorkspaceCliResult> {
  const parsed = parseWorkspaceCommand(input.argv);
  if (!parsed.ok) {
    return { isHandled: true, exitCode: printUsageFailure(input.environment, parsed.error) };
  }
  if (parsed.value === undefined) {
    return { isHandled: false, exitCode: EXIT_CODE.ok };
  }
  if ("isHelp" in parsed.value) {
    const exitCode = printFamilyHelp({
      family: "workspace",
      drawing: parsed.value,
      environment: input.environment,
    });
    return { isHandled: true, exitCode };
  }
  const command = parsed.value;
  return {
    isHandled: true,
    exitCode: await runWorkspaceAction({ command, environment: input.environment, tty: input.tty }),
  };
}

export { runWorkspaceCli };
