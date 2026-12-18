import { expect, test } from "bun:test";
import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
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

test("a message steered into a turn whose opener agy refused ends as its own success, the opener as an error", async () => {
  // Hosted seed 413006426, shrunk.
  const found = await runModel(
    [
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { ...ASK, isUnread: true },
      ASK,
      { kind: "withdraw", pick: 0 },
      { kind: "user" },
      { kind: "user" },
      { kind: "deliver" },
    ],
    { model: OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL, effort: undefined },
  );
  const ends = found.trace
    .filter((event) => event.kind === "frame")
    .map((event) => resultOf(event.line))
    .filter((result) => result !== undefined)
    .map((result) => ({ uuid: result.uuid, isError: result.isError }));

  expect(unexcused(found)).toEqual([]);
  expect(ends).toEqual([
    { uuid: "user-1", isError: false },
    { uuid: "user-4", isError: true },
    { uuid: "user-5", isError: false },
  ]);
});
