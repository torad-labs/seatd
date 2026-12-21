import {
  PIPE_CONTROL_EFFORT_CAPABILITY,
  type PipeControlSetEffortResult,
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
import type { Field } from "../style/blocks.policy.ts";
import { actionBlock, named, textField } from "../views/action-view.policy.ts";

function writeSetEffortFailure(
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

function reportSetEffortResult(context: CommandContext, result: PipeControlSetEffortResult): number {
  const wire = pipeControlResultOf(result);
  if ("status" in result) {
    return writeSetEffortFailure(context, {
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
        effort: result.effort,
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
    textField("effort", result.effort),
    textField("via", result.via),
    textField("persisted", persistedLabel),
  ];
  if (result.note !== undefined) {
    fields.push(textField("note", result.note));
  }
  const lines = actionBlock({
    look: context.report.looks.out,
    text: ["set ", named(result.seat), " to ", named(result.effort)],
    fields,
  });
  for (const line of lines) {
    printOut(context.report.output, line);
  }
  return EXIT_CODE.ok;
}

/** `seatd set-effort <seat> <effort> [--json]`: sets a live pipe seat's thinking effort. */
export async function setEffortCommand(
  command: CommandOf<"setEffort">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.setEffort(command.seat, command.effort);
  if (!outcome.ok) {
    const failure = failureOf(outcome.error);
    // A daemon that takes `pipe-control` but not the effort action cannot set it at all: that is `unsupported`,
    // which a caller must be able to tell from a seat that refused the level.
    const status = pipeControlFailureStatus(context.client.hasCapability(PIPE_CONTROL_EFFORT_CAPABILITY));
    return writeSetEffortFailure(context, { seat: command.seat, status, failure });
  }
  return reportSetEffortResult(context, outcome.value);
}
