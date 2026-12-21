import { expect, test } from "bun:test";
import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { TraceEvent } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";

test("Send now overtakes the unread retry lost through its final steer, not a completed turn", async () => {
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
  const lost = trace.findIndex((event) => event.kind === "prompt_end" && event.ending === "ended");
  const prompt = trace[lost];
  if (prompt?.kind !== "prompt_end") {
    throw new Error("the launch lost no running steer");
  }
  const last = trace.findLast((event) => event.kind === "prompt");
  expect(last).toMatchObject({ message: "user-4", joined: ["user-2", "user-3"] });
  expect(unexcused(run)).toEqual([]);

  const broken = (replacement: TraceEvent): readonly string[] =>
    sendNowViolations(trace.with(lost, replacement)).map((fault) => fault.subject);
  const notStopped = "the work it was pressed in was not stopped";
  expect(broken({ ...prompt, ending: "done" })).toContain(notStopped);
  expect(broken({ kind: "read", launch: 0, prompt: prompt.prompt, isCut: false })).toContain(notStopped);
  const missing = trace.map((event) => {
    if (event === last) {
      return { ...event, joined: ["user-2"] };
    }
    return event;
  });
  expect(sendNowViolations(missing).map((fault) => fault.subject)).toContain(notStopped);
});
