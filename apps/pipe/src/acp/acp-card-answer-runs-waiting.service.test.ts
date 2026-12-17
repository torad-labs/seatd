import { expect, test } from "bun:test";
import type { Trace } from "./_acp-model-trace.ts";
import { runModel } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

/*
 * No message starts a turn while `agy`'s card is open (`nextRunnableActionIndex`). Once the person answers the card,
 * the message waiting for it runs then (`handleControlResponse`), not when something else next moves the session.
 */

const ASK: ModelOp = {
  kind: "ask",
  method: "session/request_permission",
  isIdReused: false,
  isUnread: false,
};

/**
 * Whether `agy` was given the last message Desktop sent before the run's operations were over, and so before Desktop's
 * input closed.
 */
function isLastGivenInRun(trace: Trace): boolean {
  const last = trace.findLast((event) => event.kind === "user");
  const given = trace.findIndex(
    (event) => event.kind === "prompt" && last?.kind === "user" && event.message === last.uuid,
  );
  const over = trace.findIndex((event) => event.kind === "ops_end");
  return given >= 0 && given < over;
}

test("a message waiting for agy's card between turns reaches agy once the person answers the card", async () => {
  const { trace } = await runModel([
    { kind: "user" },
    { kind: "finish", end: "end_turn" },
    ASK,
    { kind: "user", priority: "later" },
    { kind: "answer", pick: 0, isAllowed: true },
  ]);

  expect(isLastGivenInRun(trace)).toBe(true);
});
