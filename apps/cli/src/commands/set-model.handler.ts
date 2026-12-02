import { PIPE_CONTROL_CAPABILITY, type PipeControlSetModelResult } from "@seatd/protocol/verb-pipe-control";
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
import type { Field } from "../style/blocks.policy.ts";
import { actionBlock, named, textField } from "../views/action-view.policy.ts";

function writeSetModelFailure(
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

function reportSetModelResult(context: CommandContext, result: PipeControlSetModelResult): number {
  const wire = pipeControlResultOf(result);
  if ("status" in result) {
    return writeSetModelFailure(context, {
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
        seat: result.seat,
        model: result.model,
        via: result.via,
        persistedInDesktop: result.isPersistedInDesktop,
        ...(result.note !== undefined && { note: result.note }),
        ...(result.canStillLand === true && { mayStillLand: true }),
        result: wire,
      }),
    );
    return EXIT_CODE.ok;
  }
  let persistedLabel = "pipe-only";
  if (result.isPersistedInDesktop) {
    persistedLabel = "desktop";
  }
  const fields: Field[] = [
    textField("model", result.model),
    textField("via", result.via),
    textField("persisted", persistedLabel),
  ];
  if (result.note !== undefined) {
    fields.push(textField("note", result.note));
  }
  const lines = actionBlock({
    look: context.report.looks.out,
    text: ["switched ", named(result.seat), " to ", named(result.model)],
    fields,
  });
  for (const line of lines) {
    printOut(context.report.output, line);
  }
  return EXIT_CODE.ok;
}

/** `seatd set-model <seat> <model> [--json]`: switches a live Desktop pipe seat's model. */
export async function setModelCommand(
  command: CommandOf<"setModel">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.setModel(command.seat, command.model);
  if (!outcome.ok) {
    const failure = failureOf(outcome.error);
    const status = pipeControlFailureStatus(context.client.hasCapability(PIPE_CONTROL_CAPABILITY));
    return writeSetModelFailure(context, { seat: command.seat, status, failure });
  }
  return reportSetModelResult(context, outcome.value);
}
