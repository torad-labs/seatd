import type { ClientFailure } from "@seatd/client/client-failure";
import type { Output, OutWrite } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import type { Printable } from "../cli/report.service.ts";
import { plainText } from "../style/paint.policy.ts";

/*
 * What every `subscribe` stream shares, whatever it follows: a line printed as it comes, as the fleet's watch prints
 * its own, what ends the printing, and how a stream whose connection ended is reported.
 */

/** `readerGone`: standard output closed. `eventsStopped`: the daemon sends no more. */
export type PrintingEnd = "readerGone" | "eventsStopped";

export function printEventLine(output: Output, line: Printable): Promise<OutWrite> {
  if (typeof line !== "string" && output.writeOutLine !== undefined) {
    return output.writeOutLine(line);
  }
  const text = plainText([line].flat());
  if (output.writeOut === undefined) {
    output.out(text);
    return Promise.resolve("written");
  }
  return output.writeOut(text);
}

export function streamEndFailure(label: string, failure: ClientFailure | undefined): CliFailure {
  if (failure === undefined) {
    return {
      exitCode: EXIT_CODE.refused,
      error: "UNREACHABLE",
      reason: `the events of ${label} stopped: the connection ended`,
    };
  }
  const ended = failureOf(failure);
  return { ...ended, reason: `the events of ${label} stopped: ${ended.reason}` };
}

/** How the printing ends, or `callerGone` when standard input ends first under `--until-stdin-closes`. */
export function endedBy<End>(
  printing: Promise<End>,
  options: { readonly context: CommandContext; readonly isUntilStdinCloses: boolean },
): Promise<End | "callerGone"> {
  if (!options.isUntilStdinCloses) {
    return printing;
  }
  const callerGone = options.context.environment.readStdin().then((): "callerGone" => "callerGone");
  return Promise.race([printing, callerGone]);
}
