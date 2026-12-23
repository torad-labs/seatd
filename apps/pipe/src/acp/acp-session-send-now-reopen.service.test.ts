import { expect, test } from "bun:test";
import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";

test("Send now owes no stop to an unread retry lost through its final steer once the next message is taken, and owes it before", async () => {
  const run = await runModel(
    [
      { kind: "user", priority: "later" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      { kind: "user", priority: "later" },
      { kind: "exit", isPromptFirst: false },
      { kind: "send_now", pick: 0 },
    ],
    { ...DEFAULT_FLAGS, effort: "low", isLostCopyRead: false, agentVariant: "steer_done" },
  );
  const { trace } = run;
  expect(trace.findLast((event) => event.kind === "prompt")).toMatchObject({
    message: "user-4",
    joined: ["user-2", "user-3"],
  });
  expect(unexcused(run)).toEqual([]);

  const press = trace.findLastIndex((event) => event.kind === "control");
  const pressed = trace[press];
  if (pressed?.kind !== "control" || pressed.atPress?.taken !== "user-2") {
    throw new Error("Send now was not pressed with user-2 taken");
  }
  const running: TraceEvent = { ...pressed, atPress: { ...pressed.atPress, taken: undefined } };
  const subjectsOf = (events: Trace): readonly string[] =>
    sendNowViolations(events).map((fault) => fault.subject);
  expect(subjectsOf(trace.with(press, running))).toEqual(["the work it was pressed in was not stopped"]);
});
