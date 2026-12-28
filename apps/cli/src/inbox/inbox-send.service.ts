import { type InboxClientFailure, sendInboxTurn } from "@seatd/client/inbox";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import {
  commandText,
  isWaitingReceipt,
  resendArgv,
  resendLead,
  statusArgv,
  statusHint,
  uncertainHeadline,
  uncertainWhy,
} from "../cli/inbox-outcome.policy.ts";
import { type Printable, printErr } from "../cli/report.service.ts";
import { markLine } from "../style/blocks.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { InboxCommand } from "./inbox-command.policy.ts";
import {
  detailOf,
  exitFailureOf,
  type InboxDrawn,
  reportInboxError,
  reportInboxOk,
} from "./inbox-report.service.ts";

/*
 * `seatd inbox send`: hands a whole turn to the seat's turn inbox and says where it stands. A message that is only
 * accepted or held is not read yet, so its line names the command that shows how it ended. One that ends
 * `uncertain` was handed over and may not have been read: seatd does not hand it again by itself, so the words the
 * sender gave are printed back with the one command that sends them again under a new id, and the exit code is 6.
 * Nothing printed here is given to the seat.
 */

/** An `uncertain` message as the sender is told of it: its words, why, and the argv that sends them again. */
interface UncertainSend {
  readonly command: InboxCommand;
  readonly id: string;
  readonly text: string;
  readonly reason: string;
  readonly detail: string | undefined;
}

async function resolveSendText(command: InboxCommand, environment: CliEnvironment): Promise<string> {
  const { textWords } = command;
  if (textWords.length === 0 || (textWords.length === 1 && textWords[0] === "-")) {
    return await environment.readStdin();
  }
  return textWords.join(" ");
}

/** The answer of a send that ended `uncertain`: handed over, and maybe not read. Any other failure has none. */
function uncertainAnswerOf(failure: InboxClientFailure): JsonObject | undefined {
  if (failure.code === "REFUSED" && failure.answer?.receipt === "uncertain") {
    return failure.answer;
  }
  return undefined;
}

/** Each line of the text under one indent. A command's later lines are inside its quotes, so they stay as written. */
function indentedLines(text: string, indent: string): string[] {
  return text.split("\n").map((line) => `${indent}${line}`);
}

function commandLines(command: string, indent: string): string[] {
  const [first = "", ...rest] = command.split("\n");
  return [`${indent}${first}`, ...rest];
}

function reportUncertainSend(send: UncertainSend, drawn: InboxDrawn): typeof EXIT_CODE.maybeUnread {
  const { command, id, text, reason, detail } = send;
  const { seat } = command;
  const resend = [...resendArgv(command), text];
  const lead = resendLead(seat, reason);
  if (command.isJson) {
    drawn.output.out(
      JSON.stringify({
        ok: false,
        command: "inbox",
        action: command.action,
        error: "UNCERTAIN",
        reason,
        hint: `${lead} ${commandText(resend)}`,
        result: { seat, id, receipt: "uncertain", reason, detail: detail ?? null, text, resend },
      }),
    );
    return EXIT_CODE.maybeUnread;
  }
  const lines: Printable[] = [
    markLine({ look: drawn.errLook, isDone: false, text: [toned("bad", uncertainHeadline({ seat, id }))] }),
    `  ${uncertainWhy({ seat, reason, detail })}`,
    "  The message:",
    ...indentedLines(text, "    "),
    `  ${lead}`,
    ...commandLines(commandText(resend), "    "),
  ];
  for (const line of lines) {
    printErr(drawn.output, line);
  }
  return EXIT_CODE.maybeUnread;
}

/** A send that did not end well: `uncertain` with the sender's words and the way on, any other as the inbox said it. */
function reportSendFailure(
  send: Pick<UncertainSend, "command" | "id" | "text"> & { readonly failure: InboxClientFailure },
  drawn: InboxDrawn,
): number {
  const { command, id, text, failure } = send;
  const answer = uncertainAnswerOf(failure);
  if (answer === undefined) {
    return reportInboxError({
      command,
      failure: exitFailureOf(failure),
      output: drawn.output,
      look: drawn.errLook,
    });
  }
  return reportUncertainSend({ command, id, text, reason: failure.reason, detail: detailOf(answer) }, drawn);
}

/** The line under a message that is not read yet, and the same command as an argv for a script. */
function waitingParts(
  command: InboxCommand,
  sent: { readonly id: string; readonly receipt: string },
): { readonly lines: readonly Printable[]; readonly fields: JsonObject } {
  if (!isWaitingReceipt(sent.receipt)) {
    return { lines: [], fields: {} };
  }
  const message = { root: command.root, isJson: command.isJson, seat: command.seat, id: sent.id };
  return { lines: [`  ${statusHint(message)}`], fields: { status: statusArgv(message) } };
}

async function executeSend(
  input: {
    readonly command: InboxCommand;
    readonly socketPath: string;
    readonly environment: CliEnvironment;
  } & InboxDrawn,
): Promise<number> {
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
    return reportSendFailure({ command, id, text, failure: sent.error }, input);
  }
  const { receipt, ahead, holds } = sent.value;
  const waiting = waitingParts(command, { id, receipt });
  return reportInboxOk({
    command,
    result: { seat: command.seat, id, receipt, ahead: ahead ?? null, holds: [...holds], ...waiting.fields },
    lines: [
      markLine({
        look: outLook,
        isDone: true,
        text: [toned("name", command.seat), ` ${receipt} `, toned("dim", `(${id})`)],
      }),
      ...waiting.lines,
    ],
    output,
  });
}

export { executeSend };
