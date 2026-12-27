import { expect, test } from "bun:test";
import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { result } from "./_acp-model-trace-lines.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";

// ACP_MODEL_SEED=1735179794 ACP_MODEL_PATH=4546:0:0:0:3:0:0:2:13:21:20:20:26:27:27:27
const operations: readonly ModelOp[] = [
  { kind: "slow_open", isSlow: true },
  { kind: "user" },
  { kind: "user" },
  { kind: "mode", mode: "default" },
  { kind: "send_now", pick: 0 },
  { kind: "user" },
  { kind: "send_now", pick: 0 },
];
const model: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const violation = [{ subject: "a waiting message went ahead of it", about: "user-5" }];

function prompts(trace: Trace): string[] {
  return trace.flatMap((event) => {
    if (event.kind === "prompt" && event.message !== undefined) {
      return [event.message];
    }
    return [];
  });
}

test("seed 1735179794: the taken message steers the promoted pre-mode turn, not a turn ahead of Send now", async () => {
  const run = await runModel(operations, { model, effort: "low" });
  const { trace } = run;
  const press = trace.findLastIndex((event) => event.kind === "control");
  const second = trace[press];
  if (second?.kind !== "control" || !second.atPress) {
    throw new Error("Missing second Send now");
  }
  expect(second.atPress).toMatchObject({
    taken: "user-1",
    queue: ["user-2", { control: "desktop-3" }, "user-5"],
  });
  expect(prompts(trace)).toEqual(["user-2", "user-1", "user-5"]);
  expect(unexcused(run)).toEqual([]);

  // The old settings do not cover an arbitrary waiting message.
  const unrelated: TraceEvent = { ...second, atPress: { ...second.atPress, taken: "another" } };
  expect(sendNowViolations(trace.with(press, unrelated))).toMatchObject(violation);
  // Nor may the taken message open an unstopped turn of its own.
  const steer = trace.findIndex((event) => event.kind === "prompt" && event.message === "user-1");
  const separate = trace.toSpliced(steer, 0, result("user-2"));
  expect(sendNowViolations(separate)).toMatchObject(violation);
  // Once the change has been served, the earlier opener cannot go first either.
  const served = trace.map((event): TraceEvent => {
    if (event.kind === "control" && event.id === "desktop-3") {
      return { ...event, servedAt: press };
    }
    return event;
  });
  expect(sendNowViolations(served)).toMatchObject(violation);
});
