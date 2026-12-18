import type { ClientFailure } from "@seatd/client/client-failure";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Result } from "@seatd/protocol/protocol-result";
import { seatEndFields } from "@seatd/protocol/seat-end";
import { markLine } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Looks } from "../style/look.policy.ts";
import { plainText, toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";
import type { Output } from "./cli-environment.types.ts";
import { typedInvocation } from "./command-alias.policy.ts";
import type { CommandName } from "./command-line.policy.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "./exit-codes.policy.ts";

/** The words of a refusal code a person reads: `UNKNOWN_SEAT` is an unknown seat, `USAGE` a bad invocation. */
function codeWords(error: string): string {
  switch (error) {
    case "USAGE":
      return "bad invocation";
    case "PROTOCOL":
      return "protocol error";
    default:
      return error.toLowerCase().replaceAll("_", " ");
  }
}

/** What the refusal says, in the voice of the failure that happened. */
function failureText(failure: CliFailure): string {
  switch (failure.error) {
    case "UNREACHABLE":
      return `cannot reach the daemon: ${failure.reason}`;
    case "NO_ROOT":
    case "NO_TOKEN":
    case "TOKEN_UNREADABLE":
    case "NAME_CONFLICT":
    case "DELIVERY_FAILED":
    case "DELIVERY_UNVERIFIABLE":
    case "DELIVERY_UNSETTLED":
    case "DOCTOR_FAILED":
      return failure.reason;
    default: {
      const words = codeWords(failure.error);
      if (failure.reason.startsWith(`${words}: `)) {
        return failure.reason;
      }
      return `${words}: ${failure.reason}`;
    }
  }
}

/** Prints one line on a stream: text as it is, a styled line painted, or as plain text by a sink that cannot. */
function printOn(output: Output, input: { readonly stream: "out" | "err"; readonly line: Printable }): void {
  const { stream, line } = input;
  if (typeof line === "string") {
    output[stream](line);
    return;
  }
  let painter = output.errLine;
  if (stream === "out") {
    painter = output.outLine;
  }
  if (painter === undefined) {
    output[stream](plainText(line));
  } else {
    painter.call(output, line);
  }
}

/**
 * One line of what a command prints. Text is printed as it is, escaped as every line is: the seat's own
 * screen, a capture, a line a script reads. A styled line is drawn as its stream is: colored on a
 * terminal, cut to the width it has.
 */
export type Printable = string | Line;

/** Prints one line on standard output. */
export function printOut(output: Output, line: Printable): void {
  printOn(output, { stream: "out", line });
}

/** Prints one line on standard error. */
export function printErr(output: Output, line: Printable): void {
  printOn(output, { stream: "err", line });
}

/**
 * A refusal as a person reads it: a cross, the command and what it acted on, what went wrong, and then
 * the refusal's code and the exit code the command ends with, and what to do next when the failure says.
 */
export function refusalBlock(context: ReportContext, failure: CliFailure): Block {
  let invocation = typedInvocation(context.command);
  if (context.subject !== undefined) {
    invocation = `${invocation} ${context.subject}`;
  }
  const block: Line[] = [
    markLine({
      look: context.looks.err,
      isDone: false,
      text: [toned("name", invocation), `: ${failureText(failure)}`],
    }),
    ["  ", toned("dim", `${failure.error} ${glyphsOf(context.looks.err).dot} exit ${failure.exitCode}`)],
  ];
  if (failure.hint !== undefined) {
    block.push(["  ", toned("accent", `${glyphsOf(context.looks.err).arrow} ${failure.hint}`)]);
  }
  return block;
}

/** What a successful command prints: the object for `--json`, and the lines for a person. */
export interface View {
  readonly wire: JsonValue;
  readonly out: readonly Printable[];
  readonly err: readonly Printable[];
}

/** A view with nothing for stderr. */
export function viewOf(input: { readonly wire: JsonValue; readonly out: readonly Printable[] }): View {
  return { wire: input.wire, out: input.out, err: [] };
}

/** Where a command's words go, and in which form. */
export interface ReportContext {
  readonly command: CommandName;
  readonly isJson: boolean;
  readonly output: Output;
  /** How each stream is drawn: what a view is laid out for. */
  readonly looks: Looks;
  /** What the command acts on, as the line named it: a seat, a group, a message. */
  readonly subject?: string | undefined;
}

/** Prints a success and returns exit 0. */
export function reportSuccess(context: ReportContext, view: View): typeof EXIT_CODE.ok {
  if (context.isJson) {
    context.output.out(JSON.stringify({ ok: true, command: context.command, result: view.wire }));
    return EXIT_CODE.ok;
  }
  for (const line of view.out) {
    printOut(context.output, line);
  }
  for (const line of view.err) {
    printErr(context.output, line);
  }
  return EXIT_CODE.ok;
}

/**
 * Prints a failure and returns its exit code. `result` rides along under `--json` when the failure still
 * has something to show, such as the outbox row of a message that failed.
 */
export function reportFailure(
  context: ReportContext,
  input: { readonly failure: CliFailure; readonly result?: JsonValue },
): number {
  const { failure, result } = input;
  if (context.isJson) {
    const wire: Record<string, JsonValue> = {
      ok: false,
      command: context.command,
      error: failure.error,
      reason: failure.reason,
    };
    if (failure.hint !== undefined) {
      wire.hint = failure.hint;
    }
    Object.assign(wire, seatEndFields(failure.ended));
    if (result !== undefined) {
      wire.result = result;
    }
    context.output.out(JSON.stringify(wire));
  } else {
    for (const line of refusalBlock(context, failure)) {
      printErr(context.output, line);
    }
  }
  return failure.exitCode;
}

/** Prints what a verb returned, or why it did not, and returns the exit code. */
export function reportOutcome<Value>(
  context: ReportContext,
  input: { readonly outcome: Result<Value, ClientFailure>; view(value: Value): View },
): number {
  const { outcome, view } = input;
  if (outcome.ok) {
    return reportSuccess(context, view(outcome.value));
  }
  return reportFailure(context, { failure: failureOf(outcome.error) });
}
