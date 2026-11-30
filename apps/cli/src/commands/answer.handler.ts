import {
  PIPE_CONTROL_CAPABILITY,
  type PipeControlAnswerQuestionResult,
} from "@seatd/protocol/verb-pipe-control";
import { pipeControlResultOf } from "@seatd/protocol/verb-pipe-control-results";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import {
  jsonOutputLine,
  type PipeControlAnsweredStatus,
  pipeControlErrorCode,
  pipeControlFailureStatus,
} from "../cli/pipe-control-command.policy.ts";
import { printErr, printOut, refusalBlock } from "../cli/report.service.ts";
import { actionBlock, named, textField } from "../views/action-view.policy.ts";

function writeAnswerFailure(
  context: CommandContext,
  input: {
    readonly seat: string;
    readonly status: PipeControlAnsweredStatus | "refused";
    readonly failure: CliFailure;
    readonly wire?: ReturnType<typeof pipeControlResultOf> | undefined;
  },
): number {
  const { report } = context;
  if (report.isJson) {
    report.output.out(
      jsonOutputLine({
        ok: false,
        command: context.report.command,
        status: input.status,
        seat: input.seat,
        error: input.failure.error,
        reason: input.failure.reason,
        ...(input.wire !== undefined && { result: input.wire }),
      }),
    );
  } else {
    for (const line of refusalBlock(report, input.failure)) {
      printErr(report.output, line);
    }
  }
  return input.failure.exitCode;
}

function reportAnswerResult(context: CommandContext, result: PipeControlAnswerQuestionResult): number {
  const wire = pipeControlResultOf(result);
  if (result.status !== "answered") {
    return writeAnswerFailure(context, {
      seat: result.seat,
      status: result.status,
      failure: {
        exitCode: EXIT_CODE.refused,
        error: pipeControlErrorCode(result.status),
        reason: result.reason,
      },
      wire,
    });
  }
  if (context.report.isJson) {
    context.report.output.out(
      jsonOutputLine({
        ok: true,
        command: context.report.command,
        status: "answered",
        seat: result.seat,
        requestId: result.requestId,
        toolUseId: result.toolUseId,
        behavior: result.behavior,
        result: wire,
      }),
    );
    return EXIT_CODE.ok;
  }
  const lines = actionBlock({
    look: context.report.looks.out,
    text: ["answered question on ", named(result.seat)],
    fields: [
      textField("request", result.requestId),
      textField("tool use", result.toolUseId),
      textField("behavior", result.behavior),
    ],
  });
  for (const line of lines) {
    printOut(context.report.output, line);
  }
  return EXIT_CODE.ok;
}

/** `seatd answer <seat> ...`: answers or denies a pending AskUserQuestion on a live Desktop pipe seat. */
export async function answerCommand(command: CommandOf<"answer">, context: CommandContext): Promise<number> {
  const outcome = await context.client.answerQuestion(command.seat, {
    ...(command.toolUseId !== undefined && { toolUseId: command.toolUseId }),
    ...(command.answers !== undefined && { answers: command.answers }),
    ...(command.annotations !== undefined && { annotations: command.annotations }),
    ...(command.deny === true && { deny: true }),
    ...(command.message !== undefined && { message: command.message }),
  });
  if (!outcome.ok) {
    const failure = failureOf(outcome.error);
    const status = pipeControlFailureStatus(context.client.hasCapability(PIPE_CONTROL_CAPABILITY));
    return writeAnswerFailure(context, { seat: command.seat, status, failure });
  }
  return reportAnswerResult(context, outcome.value);
}
