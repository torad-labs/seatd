import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { DraftText, SubmitDraftResult } from "@seatd/protocol/verb-submit-draft";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";
import type { Block } from "../style/rich-line.types.ts";
import { actionBlock, named, textField } from "../views/action-view.policy.ts";

/*
 * `seatd submit-draft`, in two calls through `submitDraft`. `submit-draft <seat>` looks and presses nothing: it prints
 * the box's text, its id and the command that submits that text, and exits 0 when there is a draft.
 * `submit-draft <seat> --draft <id>` presses Enter once, only on the text with that id, and exits 0 only when the
 * draft was submitted. Every other outcome exits 5, the outcome waited for did not come, with the daemon's answer
 * under `--json`; an unknown seat exits 3 and a refusal 4, as every seat command does.
 */

/** The command that presses Enter on the draft whose id a look reported. */
function pressCommandOf(seat: string, draft: DraftText): string {
  return `seatd submit-draft ${seat} --draft ${draft.id}`;
}

const NO_KEY_FAILURES: Readonly<Record<"dialog" | "inputHidden" | "noDraft", Omit<CliFailure, "exitCode">>> =
  {
    dialog: {
      error: "DIALOG_OPEN",
      reason: "a dialog had focus on the frame seatd looked at, and Enter would answer it; no key was sent",
    },
    inputHidden: {
      error: "INPUT_HIDDEN",
      reason:
        "the seat's input box was not drawn on the frame seatd looked at, so it cannot see a draft; no key was sent",
    },
    noDraft: { error: "NO_DRAFT", reason: "the seat's input box was empty; no key was sent" },
  };

/** Why the draft did not go, by outcome, in the words a script matches and a person reads. */
function notSubmittedOf(seat: string, result: SubmitDraftResult): Omit<CliFailure, "exitCode"> {
  switch (result.outcome) {
    case "dialog":
    case "inputHidden":
    case "noDraft":
      return NO_KEY_FAILURES[result.outcome];
    case "notCleared":
      return {
        error: "NOT_CLEARED",
        reason:
          "Enter was pressed once and the input box did not empty; each press with a matching id is one more Enter, and another could answer a dialog",
        hint: `look again before pressing anything: seatd submit-draft ${seat}`,
      };
    case "seatEnded":
      return {
        error: "SEAT_ENDED",
        reason: "Enter was pressed once and then the seat ended, as a draft such as /exit ends its program",
      };
    case "draftChanged":
      return draftChangedOf(seat, result.draft);
    default:
      return {
        error: "UNKNOWN_OUTCOME",
        reason: `the daemon answered ${result.outcome}, which this form of the command does not expect; enterPresses says whether it pressed Enter`,
      };
  }
}

/**
 * Which rows seatd read, in words. A box scrolled past its draft's start shows only its last rows, so seatd read only
 * those. That is the one way seatd can tell a box hides text: a box not scrolled past its start may still hide rows
 * below what it shows, so it is never told as the whole draft. An older daemon does not say, which is not known.
 */
const ROWS_READ: Readonly<Record<"scrolled" | "notScrolled" | "unsaid", string>> = {
  scrolled:
    "only the rows shown were read, since the box is scrolled past the draft's start; the id covers only those rows, and seatd cannot see the rest",
  notScrolled:
    "the rows shown; the box is not scrolled past the draft's start, and rows a box hides below what it shows, if any, are not read either",
  unsaid: "not known: this daemon does not say whether the box is scrolled past the draft's start",
};

function rowsReadOf(draft: DraftText): string {
  if (draft.isScrolledPastStart === undefined) {
    return ROWS_READ.unsaid;
  }
  if (draft.isScrolledPastStart === true) {
    return ROWS_READ.scrolled;
  }
  return ROWS_READ.notScrolled;
}

function draftChangedOf(seat: string, draft: DraftText | undefined): Omit<CliFailure, "exitCode"> {
  if (draft === undefined) {
    return {
      error: "DRAFT_CHANGED",
      reason: "the input box's text changed since the look; nothing was pressed",
    };
  }
  return {
    error: "DRAFT_CHANGED",
    reason: `the input box's text changed since the look, so nothing was pressed; it now holds draft ${draft.id}: ${JSON.stringify(draft.text)}; rows read: ${rowsReadOf(draft)}`,
    hint: `to submit that text: ${pressCommandOf(seat, draft)}`,
  };
}

function wireOf(seat: string, result: SubmitDraftResult): JsonObject {
  const wire: JsonObject = {
    seat,
    outcome: result.outcome,
    enterPresses: result.enterPresses,
    screenHash: result.screenHash,
  };
  if (result.draft === undefined) {
    return wire;
  }
  const { id, text, isScrolledPastStart } = result.draft;
  if (isScrolledPastStart === undefined) {
    return { ...wire, draft: { id, text } };
  }
  return { ...wire, draft: { id, text, scrolledPastStart: isScrolledPastStart } };
}

/** A look that found a draft: its text and id, which rows were read, that nothing was pressed, and how to submit it. */
function lookedView(
  context: CommandContext,
  seat: string,
  result: SubmitDraftResult & { readonly draft: DraftText },
): Block {
  return actionBlock({
    look: context.report.looks.out,
    text: ["the input box in ", named(seat), " holds a draft; nothing was pressed"],
    fields: [
      textField("text", result.draft.text),
      textField("id", result.draft.id),
      textField("rows read", rowsReadOf(result.draft)),
      textField("to submit it", pressCommandOf(seat, result.draft)),
      textField("screen hash", result.screenHash),
    ],
  });
}

export async function submitDraftCommand(
  command: CommandOf<"submitDraft">,
  context: CommandContext,
): Promise<number> {
  const { seat, draft } = command;
  const outcome = await context.client.submitDraft({ seat, draft });
  if (!outcome.ok) {
    return reportFailure(context.report, { failure: failureOf(outcome.error) });
  }
  const result = outcome.value;
  const wire = wireOf(seat, result);
  if (draft === undefined && result.outcome === "draft" && result.draft !== undefined) {
    return reportSuccess(
      context.report,
      viewOf({ wire, out: lookedView(context, seat, { ...result, draft: result.draft }) }),
    );
  }
  if (result.outcome !== "submitted") {
    const failure: CliFailure = { exitCode: EXIT_CODE.deliveryFailed, ...notSubmittedOf(seat, result) };
    return reportFailure(context.report, { failure, result: wire });
  }
  const out = actionBlock({
    look: context.report.looks.out,
    text: ["pressed Enter once on the draft in ", named(seat), "; the input box emptied"],
    fields: [textField("screen hash", result.screenHash)],
  });
  return reportSuccess(context.report, viewOf({ wire, out }));
}
