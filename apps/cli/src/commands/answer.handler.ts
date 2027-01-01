import {
  PIPE_CONTROL_CAPABILITY,
  PIPE_CONTROL_PERMISSION_CAPABILITY,
  type PipeControlAnswerQuestionResult,
} from "@seatd/protocol/verb-pipe-control";
import { pipeControlResultOf } from "@seatd/protocol/verb-pipe-control-results";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { pipeControlFailureStatus } from "../cli/pipe-control-command.policy.ts";
import { printOut } from "../cli/report.service.ts";
import { actionBlock, named, textField } from "../views/action-view.policy.ts";
import { reportNotDone, reportPipeControlFailure } from "./pipe-control-report.service.ts";

/** What was answered, as a person is told it. */
const ASKED = { answerQuestion: "question", answerPermission: "request to use a tool" } as const;

function reportAnswerResult(context: CommandContext, result: PipeControlAnswerQuestionResult): number {
  if (result.status !== "answered") {
    return reportNotDone(context, result);
  }
  if (context.report.isJson) {
    context.report.output.out(
      JSON.stringify({
        ok: true,
        command: context.report.command,
        status: "answered",
        seat: result.seat,
        requestId: result.requestId,
        toolUseId: result.toolUseId,
        behavior: result.behavior,
        result: pipeControlResultOf(result),
      }),
    );
    return EXIT_CODE.ok;
  }
  const lines = actionBlock({
    look: context.report.looks.out,
    text: [`answered ${ASKED[result.kind]} on `, named(result.seat)],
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

/** Allows or denies the one request to use a tool the command names. */
async function answerPermission(
  command: CommandOf<"answer"> & { readonly permission: NonNullable<CommandOf<"answer">["permission"]> },
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.answerPermission(command.seat, command.permission);
  if (!outcome.ok) {
    const failure = failureOf(outcome.error);
    const status = pipeControlFailureStatus(context.client.hasCapability(PIPE_CONTROL_PERMISSION_CAPABILITY));
    return reportPipeControlFailure(context, { seat: command.seat, status, failure });
  }
  return reportAnswerResult(context, outcome.value);
}

/**
 * `seatd answer <seat> ...`: answers or denies a pending AskUserQuestion on a live Desktop pipe seat, or allows or
 * denies one pending request to use a tool.
 */
export async function answerCommand(command: CommandOf<"answer">, context: CommandContext): Promise<number> {
  const { permission } = command;
  if (permission !== undefined) {
    return await answerPermission({ ...command, permission }, context);
  }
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
    return reportPipeControlFailure(context, { seat: command.seat, status, failure });
  }
  return reportAnswerResult(context, outcome.value);
}
