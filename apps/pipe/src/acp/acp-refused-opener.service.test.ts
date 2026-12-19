import { expect, test } from "bun:test";
import { createFakeAgy, createLineStream, createSessionHarness, ROSTER_RESULT } from "./_acp-fake.ts";
import { type LaunchFlags, OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import { resultOf } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * `agy` turns a turn's opening message away at the door while it waits on a question the translator has not read,
 * and refuses the message steered after it for the same reason; then it withdraws the question, and the steered
 * message may run. Each message ends as what happened to it: the opening one as the error its refusal is, and the
 * steered one, which `agy` then takes and answers, as a success of its own. Desktop's turn ends with one result naming
 * its opening message, so the steered message runs in a turn of its own (`isOpenerRefused`), not inside the refused
 * one, where `agy`'s answer to it would sit under the opening message's error.
 */

const INTERNAL_ERROR = -32_603;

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

async function runRefusedOpenerAfterSteer(
  refusal: Extract<AcpAnswer, { readonly kind: "refused" }>,
): Promise<readonly Record<string, unknown>[]> {
  const opener = Promise.withResolvers<AcpAnswer>();
  const steer = Promise.withResolvers<AcpAnswer>();
  let promptCount = 0;
  const agy = createFakeAgy((method) => {
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      promptCount += 1;
      if (promptCount === 1) {
        return opener.promise;
      }
      return steer.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: [`--model=${OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL}`],
    agy,
  });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, canSteerTurns: true }, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Open" } });
  await waitUntil(() => promptCount === 1, "opening prompt sent");
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Steer" } });
  await waitUntil(() => promptCount === 2, "steered prompt sent");
  opener.resolve(refusal);
  await Bun.sleep(0);
  steer.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"), "turn result");
  stdin.end();
  await running;
  return harness.emitted;
}

test("an opening prompt that fails with a non-door refusal before a steer finishes ends the turn as an error", async () => {
  const emitted = await runRefusedOpenerAfterSteer({
    kind: "refused",
    code: INTERNAL_ERROR,
    message: "Internal error",
  });
  const results = emitted.filter((line) => line.type === "result");
  const replays = emitted.filter((line) => line.type === "user" && line.uuid === "u-2");
  expect(replays).toHaveLength(1);
  expect(results).toHaveLength(1);
  expect(results[0]?.user_message_uuid).toBe("u-1");
  expect(results[0]?.is_error).toBe(true);
});

test("an opening prompt refused at the door after a steer was sent ends the turn as an error", async () => {
  const emitted = await runRefusedOpenerAfterSteer({
    kind: "refused",
    code: INTERNAL_ERROR,
    message: "Can't add this prompt to session s: answer the permission first, then send this prompt again",
  });
  const results = emitted.filter((line) => line.type === "result");
  const replays = emitted.filter((line) => line.type === "user" && line.uuid === "u-2");
  expect(replays).toHaveLength(1);
  expect(results).toHaveLength(1);
  expect(results[0]?.user_message_uuid).toBe("u-1");
  expect(results[0]?.is_error).toBe(true);
});

const REVIVED_OPENER_PROMPT = 2;
const REVIVED_STEER_PROMPT = 3;

test("after a mid-turn exit revives the opener, a refusal on the revived opener before a steer finishes ends the turn as an error", async () => {
  const revivedOpener = Promise.withResolvers<AcpAnswer>();
  const steer = Promise.withResolvers<AcpAnswer>();
  let promptCount = 0;
  const agy = createFakeAgy((method) => {
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      promptCount += 1;
      if (promptCount === 1) {
        return { kind: "ended" };
      }
      if (promptCount === REVIVED_OPENER_PROMPT) {
        return revivedOpener.promise;
      }
      return steer.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: [`--model=${OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL}`],
    agy,
  });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, canSteerTurns: true }, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Open" } });
  await waitUntil(() => promptCount === REVIVED_OPENER_PROMPT, "revived opener sent");
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Steer" } });
  await waitUntil(() => promptCount === REVIVED_STEER_PROMPT, "steer sent into revived turn");
  revivedOpener.resolve({ kind: "refused", code: INTERNAL_ERROR, message: "Internal error" });
  await Bun.sleep(0);
  steer.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"), "turn result");
  stdin.end();
  await running;

  const results = harness.emitted.filter((line) => line.type === "result");
  const replays = harness.emitted.filter((line) => line.type === "user" && line.uuid === "u-2");
  expect(replays).toHaveLength(1);
  expect(results).toHaveLength(1);
  expect(results[0]?.user_message_uuid).toBe("u-1");
  expect(results[0]?.is_error).toBe(true);
});
