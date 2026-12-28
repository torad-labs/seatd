import type { InboxClientFailure } from "@seatd/client/inbox";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { type Printable, printErr, printOut } from "../cli/report.service.ts";
import { markLine } from "../style/blocks.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { InboxCommand } from "./inbox-command.policy.ts";

/*
 * How every `seatd inbox <action>` prints what it came to: one JSON envelope under `--json`, and concise lines for a
 * person otherwise, a result on standard output and a refusal on standard error.
 */

/** Where an inbox action prints, and how each stream is drawn. */
interface InboxDrawn {
  readonly output: Output;
  readonly outLook: Look;
  readonly errLook: Look;
}

/** Why an inbox action did not do what it was asked, and what to do next when that is known. */
interface InboxFailure {
  readonly error: string;
  readonly reason: string;
  readonly exitCode: number;
  readonly hint?: string | undefined;
}

function textFieldOf(record: JsonObject, key: string): string {
  const field = record[key];
  if (typeof field === "string") {
    return field;
  }
  return "";
}

/** The daemon's own detail on an answer, when it gave one. */
function detailOf(answer: JsonObject): string | undefined {
  if (typeof answer.detail === "string") {
    return answer.detail;
  }
  return undefined;
}

function reportInboxError(input: {
  readonly command: InboxCommand;
  readonly failure: InboxFailure;
  readonly output: Output;
  readonly look: Look;
}): number {
  const { command, failure, output, look } = input;
  if (command.isJson) {
    output.out(
      JSON.stringify({
        ok: false,
        command: "inbox",
        action: command.action,
        error: failure.error,
        reason: failure.reason,
        ...(failure.hint !== undefined && { hint: failure.hint }),
      }),
    );
    return failure.exitCode;
  }
  printErr(output, markLine({ look, isDone: false, text: [toned("bad", failure.reason)] }));
  if (failure.hint !== undefined) {
    printErr(output, `  ${failure.hint}`);
  }
  return failure.exitCode;
}

/** A refusal the turn inbox gave, or a socket that did not answer: exit 4, with the inbox's own code and reason. */
function exitFailureOf(failure: InboxClientFailure): InboxFailure {
  return { error: failure.code, reason: failure.reason, exitCode: EXIT_CODE.refused };
}

function reportInboxOk(input: {
  readonly command: InboxCommand;
  readonly result: JsonObject;
  readonly lines: readonly Printable[];
  readonly output: Output;
}): typeof EXIT_CODE.ok {
  const { command, result, lines, output } = input;
  if (command.isJson) {
    output.out(JSON.stringify({ ok: true, command: "inbox", action: command.action, result }));
    return EXIT_CODE.ok;
  }
  for (const line of lines) {
    printOut(output, line);
  }
  return EXIT_CODE.ok;
}

export type { InboxDrawn };
export { detailOf, exitFailureOf, reportInboxError, reportInboxOk, textFieldOf };
