import { expect, test } from "bun:test";
import { type LaunchFlags, OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import { resultOf } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

/*
 * `agy` turns a turn's opening message away at the door while it waits on a question the translator has not read,
 * and refuses the message steered after it for the same reason; then it withdraws the question, and the steered
 * message may run. Each message ends as what happened to it: the opening one as the error its refusal is, and the
 * steered one, which `agy` then takes and answers, as a success of its own. Desktop's turn ends with one result naming
 * its opening message, so the steered message runs in a turn of its own (`isOpenerRefused`), not inside the refused
 * one, where `agy`'s answer to it would sit under the opening message's error.
 */

const ASK: ModelOp = {
  kind: "ask",
  method: "session/request_permission",
  isIdReused: false,
  isUnread: false,
};

/** Hosted seed 413006426, shrunk: a turn whose opener `agy` refuses, and a message sent behind it. */
const REFUSED_TURN: readonly ModelOp[] = [
  { kind: "user" },
  { kind: "finish", end: "end_turn" },
  { ...ASK, isUnread: true },
  ASK,
  { kind: "withdraw", pick: 0 },
  { kind: "user" },
  { kind: "user" },
  { kind: "deliver" },
];

const FLAGS: LaunchFlags = { model: OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL, effort: undefined };

/** Each result Desktop was given, in order: the message it names and whether it is an error. */
function endsOf(trace: Trace): readonly { readonly uuid: string | null; readonly isError: boolean }[] {
  return trace
    .filter((event) => event.kind === "frame")
    .map((event) => resultOf(event.line))
    .filter((result) => result !== undefined)
    .map((result) => ({ uuid: result.uuid, isError: result.isError }));
}

/** Where in the run `agy` was given `message`, and where Desktop was told the turn `opener` opened had ended. */
function givenAndEnded(trace: Trace, message: string, opener: string): { given: number; ended: number } {
  return {
    given: trace.findIndex((event) => event.kind === "prompt" && event.message === message),
    ended: trace.findIndex((event) => event.kind === "frame" && resultOf(event.line)?.uuid === opener),
  };
}

test("a message steered into a turn whose opener agy refused ends as its own success, the opener as an error", async () => {
  const found = await runModel(REFUSED_TURN, FLAGS);

  expect(unexcused(found)).toEqual([]);
  expect(endsOf(found.trace)).toEqual([
    { uuid: "user-1", isError: false },
    { uuid: "user-4", isError: true },
    { uuid: "user-5", isError: false },
  ]);
});

test("once the refused turn is over, a message sent into the next turn is steered into it before it ends", async () => {
  // Seed 1258292849: the refusal must not outlive its turn, or every later turn turns its steered messages away.
  const found = await runModel(
    [
      ...REFUSED_TURN,
      { kind: "finish", end: "end_turn" },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
      { kind: "user" },
      { kind: "deliver" },
      { kind: "finish", end: "end_turn" },
      { kind: "finish", end: "end_turn" },
    ],
    FLAGS,
  );
  const { given, ended } = givenAndEnded(found.trace, "user-7", "user-6");

  // user-6 opens the clean turn after the refused one; user-7 is sent while it runs.
  expect(given).toBeGreaterThanOrEqual(0);
  expect(given).toBeLessThan(ended);
  expect(unexcused(found)).toEqual([]);
});
