import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { SubmitDraftResult } from "@seatd/protocol/verb-submit-draft";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";
import { actionBlock, named, textField } from "../views/action-view.policy.ts";

/*
 * `seatd submit-draft`: Enter pressed at most once on text already in a seat's input box, through `submitDraft`.
 * Only `submitted` exits 0. Every other outcome exits 5, the outcome waited for did not come, with the daemon's
 * answer under `--json`; an unknown seat exits 3 and a refusal 4, as every seat command does.
 */

type NotSubmitted = Exclude<SubmitDraftResult["outcome"], "submitted">;

/** Why the draft did not go, by outcome, in the words a script matches and a person reads. */
const NOT_SUBMITTED: Readonly<Record<NotSubmitted, { readonly error: string; readonly reason: string }>> = {
  notCleared: {
    error: "NOT_CLEARED",
    reason:
      "Enter was pressed once and the input box did not empty; read the screen before pressing anything again, since another Enter could answer a dialog",
  },
  dialog: {
    error: "DIALOG_OPEN",
    reason: "a dialog has focus on the seat's screen and Enter would answer it; no key was sent",
  },
  inputHidden: {
    error: "INPUT_HIDDEN",
    reason: "the seat's input box is not drawn, so seatd cannot see a draft; no key was sent",
  },
  noDraft: { error: "NO_DRAFT", reason: "the seat's input box is empty; no key was sent" },
  unknown: {
    error: "UNKNOWN_OUTCOME",
    reason:
      "the daemon answered an outcome this build does not know; enterPresses says whether it pressed Enter",
  },
};

function wireOf(seat: string, result: SubmitDraftResult): JsonObject {
  return {
    seat,
    outcome: result.outcome,
    enterPresses: result.enterPresses,
    screenHash: result.screenHash,
  };
}

function notSubmittedFailure(outcome: NotSubmitted): CliFailure {
  return { exitCode: EXIT_CODE.deliveryFailed, ...NOT_SUBMITTED[outcome] };
}

export async function submitDraftCommand(
  command: CommandOf<"submitDraft">,
  context: CommandContext,
): Promise<number> {
  const { seat } = command;
  const outcome = await context.client.submitDraft(seat);
  if (!outcome.ok) {
    return reportFailure(context.report, { failure: failureOf(outcome.error) });
  }
  const result = outcome.value;
  const wire = wireOf(seat, result);
  if (result.outcome !== "submitted") {
    return reportFailure(context.report, { failure: notSubmittedFailure(result.outcome), result: wire });
  }
  const out = actionBlock({
    look: context.report.looks.out,
    text: ["pressed Enter once on the draft in ", named(seat), "; the input box emptied"],
    fields: [textField("screen hash", result.screenHash)],
  });
  return reportSuccess(context.report, viewOf({ wire, out }));
}
