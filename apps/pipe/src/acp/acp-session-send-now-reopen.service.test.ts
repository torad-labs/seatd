import { expect, test } from "bun:test";
import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import { echoedOf, type TraceEvent } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import { SHOWN_STEER_LOST } from "./_acp-session-model-returned-send-now-regressions.ts";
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

test("a steer lost with the retry is no part of it only when Desktop was shown it as given and agy never read it", async () => {
  const { trace } = await runModel(SHOWN_STEER_LOST.ops, SHOWN_STEER_LOST.flags);
  const subjects = (events: typeof trace): readonly string[] =>
    sendNowViolations(events).map((fault) => fault.subject);
  const steer = trace.findLast((event) => event.kind === "prompt" && event.launch === 1);
  const last = trace.findLast((event) => event.kind === "prompt");
  expect(steer).toMatchObject({ message: "user-3" });
  expect(last).toMatchObject({ message: "user-4", joined: ["user-2"] });
  expect(subjects(trace)).toEqual([]);

  const notStopped = "the work it was pressed in was not stopped";
  const unshown = trace.filter((event) => !(event.kind === "frame" && echoedOf(event.line) === "user-3"));
  expect(unshown).toHaveLength(trace.length - 1);
  expect(subjects(unshown)).toEqual([notStopped]);
  if (steer?.kind !== "prompt") {
    throw new Error("the second launch was given no steer");
  }
  const read: TraceEvent = { kind: "read", launch: 1, prompt: steer.prompt, isCut: false };
  expect(subjects(trace.toSpliced(trace.indexOf(steer) + 1, 0, read))).toEqual([notStopped]);
});
