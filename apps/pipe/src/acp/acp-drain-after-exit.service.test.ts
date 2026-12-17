import { expect, test } from "bun:test";
import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import { answeredIdOf, type Trace } from "./_acp-model-trace.ts";
import { runModel } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * The launcher's `seatd_drain_before_replace`, sent while a turn `agy` began itself is open, waits for that turn. The
 * launcher replaces the seat only once it is answered, so when `agy` exits and the turn ends with it, the drain is
 * answered then: waiting for Desktop's input to close would wait for the launcher, which waits for the drain. Still
 * held when the session closes, it is answered by the close (#86).
 */

const OPS: readonly ModelOp[] = [
  { kind: "initialize" },
  { kind: "update", update: "agent_message_chunk" },
  { kind: "drain", canInterrupt: false },
];

/**
 * When the drain was answered: before the run's operations were over, and so before Desktop's input closed (`run`),
 * as the session closed (`close`), or never.
 */
function drainAnsweredAt(trace: Trace): "run" | "close" | "never" {
  const drain = trace.find(
    (event) => event.kind === "control" && stringField(event.request, "subtype") === TRANSLATOR_DRAIN,
  );
  const answered = trace.findIndex(
    (event) => event.kind === "frame" && drain?.kind === "control" && answeredIdOf(event.line) === drain.id,
  );
  const over = trace.findIndex((event) => event.kind === "ops_end");
  if (answered < 0) {
    return "never";
  }
  if (answered < over) {
    return "run";
  }
  return "close";
}

test("a drain held by a turn agy began itself waits while that turn runs, and is answered as the session closes", async () => {
  const { trace } = await runModel(OPS);

  expect(drainAnsweredAt(trace)).toBe("close");
});

test("a drain held by a turn agy began itself is answered when agy exits, before Desktop's input closes", async () => {
  const { trace } = await runModel([...OPS, { kind: "exit" }]);

  expect(drainAnsweredAt(trace)).toBe("run");
});
