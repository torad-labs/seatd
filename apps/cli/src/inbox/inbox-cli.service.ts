import { inboxSocketPathIn, listInboxPending, runInboxAction } from "@seatd/client/inbox";
import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { EXIT_CODE, rootFailureOf } from "../cli/exit-codes.policy.ts";
import { printFamilyHelp } from "../cli/help-run.service.ts";
import { familyHelpBlock } from "../cli/help-view.policy.ts";
import { printErr } from "../cli/report.service.ts";
import { terminalSafeOutput } from "../cli/terminal-safe.policy.ts";
import { markLine } from "../style/blocks.policy.ts";
import { toned } from "../style/paint.policy.ts";
import { looksFor, styledOutput } from "../style/styled-output.policy.ts";
import { type InboxCommand, type InboxCommandFailure, parseInboxCommand } from "./inbox-command.policy.ts";
import {
  exitFailureOf,
  type InboxDrawn,
  reportInboxError,
  reportInboxOk,
  textFieldOf,
} from "./inbox-report.service.ts";
import { executeSend } from "./inbox-send.service.ts";
import { executeStatus } from "./inbox-status.service.ts";

/*
 * Executes `seatd inbox <action>` against `<root>/inbox/<seat>.sock`, formatting structured JSON under `--json`
 * and concise human status lines otherwise. `status` alone asks the daemon's store over `seatd.sock`, so it
 * answers for a seat that has no inbox socket any more.
 */

interface InboxCliResult {
  readonly isHandled: boolean;
  readonly exitCode: number;
}

function reportUsageError(environment: CliEnvironment, failure: InboxCommandFailure): number {
  const looks = looksFor(environment, failure);
  const output = styledOutput(terminalSafeOutput(environment.output), looks);
  output.err(`seatd inbox: ${failure.reason}`);
  if (failure.isJson) {
    output.out(JSON.stringify({ ok: false, command: "inbox", error: "USAGE", reason: failure.reason }));
  }
  for (const line of familyHelpBlock("inbox", looks.err)) {
    printErr(output, line);
  }
  return EXIT_CODE.usage;
}

/** What an inbox control action is given: the command, its socket, and where and how it prints. */
interface InboxControlInput extends InboxDrawn {
  readonly command: InboxCommand;
  readonly socketPath: string;
}

/** `inbox pending`: the count of waiting messages, then a line for each with its id, receipt and reason. */
async function executePending(input: InboxControlInput): Promise<number> {
  const { command, socketPath, output, outLook, errLook } = input;
  const snapshot = await listInboxPending(socketPath);
  if (!snapshot.ok) {
    return reportInboxError({ command, failure: exitFailureOf(snapshot.error), output, look: errLook });
  }
  const summaryLine = markLine({
    look: outLook,
    isDone: true,
    text: [toned("name", command.seat), ` ${snapshot.value.count} pending message(s)`],
  });
  const detailLines = snapshot.value.answers.map((entry) => {
    const reason = textFieldOf(entry, "reason");
    let suffix = "";
    if (reason.length > 0) {
      suffix = ` (${reason})`;
    }
    return ["  ", toned("accent", textFieldOf(entry, "id")), ` ${textFieldOf(entry, "receipt")}`, suffix];
  });
  return reportInboxOk({
    command,
    result: { seat: command.seat, count: snapshot.value.count, messages: [...snapshot.value.answers] },
    lines: [summaryLine, ...detailLines],
    output,
  });
}

async function executeControl(input: InboxControlInput): Promise<number> {
  const { command, socketPath, output, outLook, errLook } = input;
  if (command.action === "pending") {
    return await executePending(input);
  }
  let actionPayload:
    | { readonly cancel: string }
    | { readonly now: string; readonly acceptsQueued: true }
    | { readonly stop: true };
  if (command.action === "cancel") {
    actionPayload = { cancel: command.messageId ?? "" };
  } else if (command.action === "now") {
    actionPayload = { now: command.messageId ?? "", acceptsQueued: true };
  } else {
    actionPayload = { stop: true };
  }
  const acted = await runInboxAction(socketPath, actionPayload);
  if (!acted.ok) {
    return reportInboxError({ command, failure: exitFailureOf(acted.error), output, look: errLook });
  }
  let receipt = "done";
  if (acted.value.receipt === "queued") {
    receipt = "queued";
  }
  return reportInboxOk({
    command,
    result: { seat: command.seat, ...acted.value },
    lines: [
      markLine({
        look: outLook,
        isDone: acted.value.receipt === "done",
        text: [toned("name", command.seat), ` ${command.action}: ${receipt}`],
      }),
    ],
    output,
  });
}

/** Runs one parsed inbox action against the seat's turn inbox socket under the root. */
async function runParsedInbox(command: InboxCommand, environment: CliEnvironment): Promise<number> {
  const looks = looksFor(environment, command);
  const output = styledOutput(terminalSafeOutput(environment.output), looks);
  const drawn = { output, outLook: looks.out, errLook: looks.err };
  if (command.action === "status") {
    return await executeStatus({ command, environment, ...drawn });
  }
  const placed = await resolveRuntimeRoot({ rootFlag: command.root, env: environment.env });
  if (!placed.ok) {
    return reportInboxError({ command, failure: rootFailureOf(placed.error), output, look: looks.err });
  }
  let socketPath: string;
  try {
    socketPath = inboxSocketPathIn(placed.value, command.seat);
  } catch (error) {
    let reason = "invalid inbox seat name";
    if (error instanceof Error) {
      reason = error.message;
    }
    return reportInboxError({
      command,
      failure: exitFailureOf({ code: "REFUSED", reason }),
      output,
      look: looks.err,
    });
  }
  if (command.action === "send") {
    return await executeSend({ command, socketPath, environment, ...drawn });
  }
  return await executeControl({ command, socketPath, ...drawn });
}

async function runInboxCli(input: {
  readonly argv: readonly string[];
  readonly environment: CliEnvironment;
}): Promise<InboxCliResult> {
  const parsed = parseInboxCommand(input.argv);
  if (!parsed.ok) {
    return { isHandled: true, exitCode: reportUsageError(input.environment, parsed.error) };
  }
  if (parsed.value === undefined) {
    return { isHandled: false, exitCode: EXIT_CODE.ok };
  }
  if ("isHelp" in parsed.value) {
    const exitCode = printFamilyHelp({
      family: "inbox",
      drawing: parsed.value,
      environment: input.environment,
    });
    return { isHandled: true, exitCode };
  }
  return { isHandled: true, exitCode: await runParsedInbox(parsed.value, input.environment) };
}

export { runInboxCli };
