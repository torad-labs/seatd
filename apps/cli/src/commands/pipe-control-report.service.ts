import type {
  PipeControlAnswerQuestionUnanswered,
  PipeControlSetEffortSet,
  PipeControlSetEffortUnset,
  PipeControlSetModelSwitched,
  PipeControlSetModelUnswitched,
} from "@seatd/protocol/verb-pipe-control";
import { pipeControlResultOf } from "@seatd/protocol/verb-pipe-control-results";
import type { CommandContext } from "../cli/command-context.types.ts";
import { type CliFailure, EXIT_CODE } from "../cli/exit-codes.policy.ts";
import {
  PIPE_CONTROL_ERROR_CODES,
  type PipeControlAnsweredStatus,
} from "../cli/pipe-control-command.policy.ts";
import { printErr, printOut, refusalBlock } from "../cli/report.service.ts";
import type { Field } from "../style/blocks.policy.ts";
import { actionBlock, named, textField } from "../views/action-view.policy.ts";

/* What `set-model`, `set-effort` and `answer` say of a pipe seat that was changed, and of one that was not. */

/** Prints why nothing was done, with the daemon's own result under `--json` when it answered; the exit code. */
function reportPipeControlFailure(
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
      JSON.stringify({
        ok: false,
        command: report.command,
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

/** The daemon took the call and answered that it did not do it. */
function reportNotDone(
  context: CommandContext,
  result: PipeControlSetModelUnswitched | PipeControlSetEffortUnset | PipeControlAnswerQuestionUnanswered,
): number {
  return reportPipeControlFailure(context, {
    seat: result.seat,
    status: result.status,
    failure: {
      exitCode: EXIT_CODE.refused,
      error: PIPE_CONTROL_ERROR_CODES[result.status],
      reason: result.reason,
    },
    wire: pipeControlResultOf(result),
  });
}

/** A seat whose model or effort is now `value`, which `verb` says a person was done: "switched" or "set". */
function reportSetting(
  context: CommandContext,
  input: {
    readonly result: PipeControlSetModelSwitched | PipeControlSetEffortSet;
    readonly field: "model" | "effort";
    readonly value: string;
    readonly verb: string;
  },
): typeof EXIT_CODE.ok {
  const { result, field, value } = input;
  const { report } = context;
  if (report.isJson) {
    report.output.out(
      JSON.stringify({
        ok: true,
        command: report.command,
        seat: result.seat,
        [field]: value,
        via: result.via,
        persistedInDesktop: result.isPersistedInDesktop,
        ...(result.note !== undefined && { note: result.note }),
        ...(result.canStillLand === true && { mayStillLand: true }),
        result: pipeControlResultOf(result),
      }),
    );
    return EXIT_CODE.ok;
  }
  let persistedLabel = "pipe-only";
  if (result.isPersistedInDesktop) {
    persistedLabel = "desktop";
  }
  const fields: Field[] = [
    textField(field, value),
    textField("via", result.via),
    textField("persisted", persistedLabel),
  ];
  if (result.note !== undefined) {
    fields.push(textField("note", result.note));
  }
  const lines = actionBlock({
    look: report.looks.out,
    text: [`${input.verb} `, named(result.seat), " to ", named(value)],
    fields,
  });
  for (const line of lines) {
    printOut(report.output, line);
  }
  return EXIT_CODE.ok;
}

export { reportNotDone, reportPipeControlFailure, reportSetting };
