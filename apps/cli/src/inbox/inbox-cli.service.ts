import {
  type InboxClientFailure,
  inboxSocketPathIn,
  listInboxPending,
  runInboxAction,
  sendInboxTurn,
} from "@seatd/client/inbox";
import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { CliEnvironment, Output } from "../cli/cli-environment.types.ts";
import { EXIT_CODE, rootFailureOf } from "../cli/exit-codes.policy.ts";
import { printFamilyHelp } from "../cli/help-run.service.ts";
import { familyHelpBlock } from "../cli/help-view.policy.ts";
import { printErr, printOut } from "../cli/report.service.ts";
import { terminalSafeOutput } from "../cli/terminal-safe.policy.ts";
import { markLine } from "../style/blocks.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import { looksFor, styledOutput } from "../style/styled-output.policy.ts";
import { type InboxCommand, type InboxCommandFailure, parseInboxCommand } from "./inbox-command.policy.ts";

/*
 * Executes `seatd inbox <action>` against `<root>/inbox/<seat>.sock`, formatting structured JSON under `--json`
 * and concise human status lines otherwise.
 */

interface InboxCliResult {
  readonly isHandled: boolean;
  readonly exitCode: number;
}

async function resolveSendText(command: InboxCommand, environment: CliEnvironment): Promise<string> {
  const { textWords } = command;
  if (textWords.length === 0 || (textWords.length === 1 && textWords[0] === "-")) {
    return await environment.readStdin();
  }
  return textWords.join(" ");
}

function reportInboxError(input: {
  readonly command: InboxCommand;
  readonly failure: { readonly error: string; readonly reason: string; readonly exitCode: number };
  readonly output: Output;
  readonly look: Look;
}): number {
  const { command, failure, output, look } = input;
  if (command.isJson) {
    output.out(
      JSON.stringify({
        ok: false,
        command: "inbox",
        action: command.action,
        error: failure.error,
        reason: failure.reason,
      }),
    );
    return failure.exitCode;
  }
  printErr(output, markLine({ look, isDone: false, text: [toned("bad", failure.reason)] }));
  return failure.exitCode;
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

function exitFailureOf(failure: InboxClientFailure): {
  readonly error: string;
  readonly reason: string;
  readonly exitCode: number;
} {
  let exitCode: number = EXIT_CODE.refused;
  if (failure.code === "REFUSED" && failure.answer?.receipt === "uncertain") {
    exitCode = EXIT_CODE.deliveryFailed;
  }
  return { error: failure.code, reason: failure.reason, exitCode };
}

function textFieldOf(record: JsonObject, key: string): string {
  const field = record[key];
  if (typeof field === "string") {
    return field;
  }
  return "";
}

function reportInboxOk(input: {
  readonly command: InboxCommand;
  readonly result: JsonObject;
  readonly lines: readonly ReturnType<typeof markLine>[];
  readonly output: Output;
}): typeof EXIT_CODE.ok {
  const { command, result, lines, output } = input;
  if (command.isJson) {
    output.out(JSON.stringify({ ok: true, command: "inbox", action: command.action, result }));
    return EXIT_CODE.ok;
  }
  for (const line of lines) {
    printOut(output, line);
  }
  return EXIT_CODE.ok;
}

async function executeSend(input: {
  readonly command: InboxCommand;
  readonly socketPath: string;
  readonly environment: CliEnvironment;
  readonly output: Output;
  readonly outLook: Look;
  readonly errLook: Look;
}): Promise<number> {
  const { command, socketPath, environment, output, outLook, errLook } = input;
  const text = await resolveSendText(command, environment);
  if (text.trim().length === 0) {
    return reportInboxError({
      command,
      failure: { error: "USAGE", reason: "inbox send text must not be blank", exitCode: EXIT_CODE.usage },
      output,
      look: errLook,
    });
  }
  const id = command.messageId ?? crypto.randomUUID();
  const sent = await sendInboxTurn({
    socketPath,
    id,
    text,
    from: command.fromLabel,
    isProgram: command.isProgram,
    isNow: command.isNow,
    isWaiting: command.isWaiting,
  });
  if (!sent.ok) {
    return reportInboxError({ command, failure: exitFailureOf(sent.error), output, look: errLook });
  }
  const { receipt, ahead, holds } = sent.value;
  return reportInboxOk({
    command,
    result: {
      seat: command.seat,
      id,
      receipt,
      ahead: ahead ?? null,
      holds: [...holds],
    },
    lines: [
      markLine({
        look: outLook,
        isDone: true,
        text: [toned("name", command.seat), ` ${receipt} `, toned("dim", `(${id})`)],
      }),
    ],
    output,
  });
}

/** What an inbox control action is given: the command, its socket, and where and how it prints. */
interface InboxControlInput {
  readonly command: InboxCommand;
  readonly socketPath: string;
  readonly output: Output;
  readonly outLook: Look;
  readonly errLook: Look;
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
  let actionPayload: { readonly cancel: string } | { readonly now: string } | { readonly stop: true };
  if (command.action === "cancel") {
    actionPayload = { cancel: command.messageId ?? "" };
  } else if (command.action === "now") {
    actionPayload = { now: command.messageId ?? "" };
  } else {
    actionPayload = { stop: true };
  }
  const acted = await runInboxAction(socketPath, actionPayload);
  if (!acted.ok) {
    return reportInboxError({ command, failure: exitFailureOf(acted.error), output, look: errLook });
  }
  return reportInboxOk({
    command,
    result: { seat: command.seat, ...acted.value },
    lines: [
      markLine({
        look: outLook,
        isDone: true,
        text: [toned("name", command.seat), ` ${command.action}: done`],
      }),
    ],
    output,
  });
}

/** Runs one parsed inbox action against the seat's turn inbox socket under the root. */
async function runParsedInbox(command: InboxCommand, environment: CliEnvironment): Promise<number> {
  const looks = looksFor(environment, command);
  const output = styledOutput(terminalSafeOutput(environment.output), looks);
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
  const drawn = { output, outLook: looks.out, errLook: looks.err };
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
