import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import { readScreenStateResult, type ScreenStateResult } from "@seatd/protocol/verb-screen-state";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { usageFailure } from "../cli/exit-codes.policy.ts";
import { type Printable, reportFailure, reportOutcome, viewOf } from "../cli/report.service.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import { toned } from "../style/paint.policy.ts";
import { stateWord } from "../style/state-tone.policy.ts";

/**
 * The verdict as it is printed. A script in a pipe reads the word alone, as it always has. On a terminal the
 * word is colored by what it means and followed by its evidence: the seat's screen, or the frame given for a
 * provider.
 */
function verdictLine(input: {
  readonly state: string;
  readonly args: { readonly seat: string } | { readonly provider: string };
  readonly context: CommandContext;
}): Printable {
  const { state, args, context } = input;
  if (!context.report.looks.out.isLive) {
    return state;
  }
  let evidence = "a frame read as ";
  let subject = "";
  if ("seat" in args) {
    evidence = "the screen of ";
    subject = args.seat;
  } else {
    subject = args.provider;
  }
  return [
    stateWord(state),
    toned("dim", ` ${glyphsOf(context.report.looks.out).dot} from ${evidence}`),
    toned("name", subject),
  ];
}

/** Raw stdin is a frame, not a JSON request. The daemon owns the only classifier and profile catalog. */
export async function screenStateCommand(
  command: CommandOf<"screenState">,
  context: CommandContext,
): Promise<number> {
  let args: { seat: string } | { provider: string; frame: string };
  if ("seat" in command) {
    args = { seat: command.seat };
  } else {
    if (context.environment.isStdinTty) {
      return reportFailure(context.report, { failure: usageFailure("pipe a raw UTF-8 frame on stdin") });
    }
    const frame = await context.environment.readStdin();
    if (new TextEncoder().encode(frame).length > MAX_FRAME_BYTES) {
      return reportFailure(context.report, {
        failure: usageFailure("frame exceeds the protocol frame limit"),
      });
    }
    args = { provider: command.provider, frame };
  }
  const outcome = await context.client.call("screenState", { args, read: readScreenStateResult });
  return reportOutcome(context.report, {
    outcome,
    view: (result: ScreenStateResult) =>
      viewOf({ wire: { state: result.state }, out: [verdictLine({ state: result.state, args, context })] }),
  });
}
