import { type CaptureResult, readCaptureResult } from "@seatd/protocol/verb-capture";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { reportOutcome } from "../cli/report.service.ts";

/** Plain text for people and tools, with a structured truncation flag under --json. */
export async function captureCommand(
  command: CommandOf<"capture">,
  context: CommandContext,
): Promise<number> {
  const args: { seat: string; lines?: number } = { seat: command.seat };
  if (command.lines !== undefined) {
    args.lines = command.lines;
  }
  const outcome = await context.client.call("capture", {
    args,
    read: readCaptureResult,
  });
  return reportOutcome(context.report, {
    outcome,
    view: (result: CaptureResult) => ({
      wire: { text: result.text, isTruncated: result.isTruncated },
      out: [result.text],
      err: [],
    }),
  });
}
