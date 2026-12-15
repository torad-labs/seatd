import type { JsonObject } from "@seatd/protocol/json-value.types";
import { type DoneResult, resultRefusal } from "@seatd/protocol/verb-done";
import type { SeatResult } from "@seatd/protocol/verb-seat-result";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { type CliFailure, usageFailure } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportOutcome, viewOf } from "../cli/report.service.ts";

/** The final result's text, or why the command cannot send it. */
type ResultTextOutcome = { readonly text: string } | { readonly failure: CliFailure };

/** The daemon refuses an empty or oversized result too; said here, it is a bad invocation that costs no round trip. */
function checkedText(text: string): ResultTextOutcome {
  const refusal = resultRefusal(text);
  if (refusal !== undefined) {
    return { failure: usageFailure(refusal) };
  }
  return { text };
}

async function fileText(path: string, context: CommandContext): Promise<ResultTextOutcome> {
  const { readTextFile } = context.environment;
  if (readTextFile === undefined) {
    return { failure: usageFailure("this environment cannot read --result-file") };
  }
  try {
    return checkedText(await readTextFile(path));
  } catch (error) {
    let reason = String(error);
    if (error instanceof Error) {
      reason = error.message;
    }
    return { failure: usageFailure(`cannot read --result-file ${path}: ${reason}`) };
  }
}

async function resultTextOf(command: CommandOf<"done">, context: CommandContext): Promise<ResultTextOutcome> {
  const source = command.text;
  switch (source.kind) {
    case "words":
      return checkedText(source.text);
    case "file":
      return await fileText(source.path, context);
    default:
      if (!source.isExplicit && context.environment.isStdinTty) {
        return {
          failure: usageFailure("no result text: give the words, - for standard input, or --result-file"),
        };
      }
      return checkedText(await context.environment.readStdin());
  }
}

function workOf(workId: string | undefined): JsonObject {
  if (workId === undefined) {
    return {};
  }
  return { workId };
}

function receiptLine(receipt: DoneResult): string {
  let line = `done: ${receipt.seat} ${receipt.episode} recorded its result; the run is stopping`;
  if (receipt.isRepeated) {
    line = `done: ${receipt.seat} ${receipt.episode} had already recorded its result; nothing was recorded again`;
  }
  return line;
}

/**
 * `seatd done`, run inside a seat with its own token: records the seat's final result and ends its own run. The
 * receipt is printed before the daemon stops the run, which happens once this command hangs up.
 */
async function doneCommand(command: CommandOf<"done">, context: CommandContext): Promise<number> {
  const text = await resultTextOf(command, context);
  if ("failure" in text) {
    return reportFailure(context.report, { failure: text.failure });
  }
  const outcome = await context.client.done({ result: text.text, workId: command.workId });
  return reportOutcome(context.report, {
    outcome,
    view: (receipt: DoneResult) =>
      viewOf({
        wire: {
          seat: receipt.seat,
          episode: receipt.episode,
          doneAt: receipt.doneAt,
          ...workOf(receipt.workId),
          repeated: receipt.isRepeated,
        },
        out: [receiptLine(receipt)],
      }),
  });
}

function endWords(answer: Extract<SeatResult, { readonly state: "exited" }>): string {
  const { end } = answer;
  if (end === undefined) {
    return "exited";
  }
  const parts = [`exited: ${end.reason}`];
  if (end.exitCode !== undefined) {
    parts.push(`exit code ${end.exitCode}`);
  }
  if (end.signal !== undefined) {
    parts.push(`signal ${end.signal}`);
  }
  return parts.join(", ");
}

function workWords(workId: string | undefined): string {
  if (workId === undefined) {
    return "";
  }
  return ` (work ${workId})`;
}

function refusalLines(lastRefusal: string | undefined): readonly string[] {
  if (lastRefusal === undefined) {
    return [];
  }
  return [`last Done refused: ${lastRefusal}`];
}

/** What `result` prints for a person: the run and its state, then the result's own lines for a Done. */
function resultLines(answer: SeatResult): readonly string[] {
  const run = `${answer.seat} ${answer.episode ?? "(no run)"}`;
  switch (answer.state) {
    case "done":
      return [`${run} done${workWords(answer.workId)}`, answer.result];
    case "running":
      return [`${run} running${workWords(answer.workId)}`, ...refusalLines(answer.lastRefusal)];
    case "exited":
      return [`${run} ${endWords(answer)}`];
    default:
      return [`${run} unknown: ${answer.reason ?? "seatd cannot say"}`];
  }
}

function resultWire(answer: SeatResult): JsonObject {
  const base = { state: answer.state, seat: answer.seat, episode: answer.episode ?? null };
  switch (answer.state) {
    case "done":
      return { ...base, doneAt: answer.doneAt, result: answer.result, ...workOf(answer.workId) };
    case "running":
      return { ...base, ...workOf(answer.workId), lastRefusal: answer.lastRefusal ?? null };
    case "exited":
      return {
        ...base,
        end: {
          reason: answer.end?.reason ?? "unknown",
          at: answer.end?.at ?? null,
          exitCode: answer.end?.exitCode ?? null,
          signal: answer.end?.signal ?? null,
        },
      };
    default:
      return { ...base, reason: answer.reason ?? null };
  }
}

/** `seatd result <seat> [--episode <seat_id>]`: how one run of a seat ended. It reads, and consumes nothing. */
async function resultCommand(command: CommandOf<"result">, context: CommandContext): Promise<number> {
  const outcome = await context.client.result({ seat: command.seat, episode: command.episode });
  return reportOutcome(context.report, {
    outcome,
    view: (answer: SeatResult) => viewOf({ wire: resultWire(answer), out: resultLines(answer) }),
  });
}

export { doneCommand, resultCommand };
