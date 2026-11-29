import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, WakeupTranscriptStep, WakeupWatcher, WakeupWatchPort } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A turn reads what `agy` has written of it before it ends, so a compaction `agy` made is drawn before the reply.
 * What that read finds is the ending turn's own: the reply `agy` already streamed is not drawn a second time and the
 * turn ends once, even when the reply's own step is still unread in `agy`'s transcript at that moment.
 */

/** A watcher whose read at the turn's end finds `steps` still unread. */
function watchWithUnread(steps: readonly WakeupTranscriptStep[]): WakeupWatchPort {
  return {
    watch: (options: Parameters<WakeupWatchPort["watch"]>[0]): WakeupWatcher => ({
      pause: (): void => undefined,
      resumeFromEnd: (): Promise<void> => Promise.resolve(),
      pollNow: (): Promise<void> => {
        for (const step of steps) {
          options.onStep(step);
        }
        return Promise.resolve();
      },
      stop: (): void => undefined,
    }),
  };
}

test("a reply whose own step is still unread when the turn ends is drawn once, and the turn ends once", async () => {
  const prompt = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return prompt.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: watchWithUnread([
      { kind: "planner", stepIndex: 7, thinking: "", content: "All green.", toolCalls: [], usage: undefined },
    ]),
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run the suites" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "session/prompt"));
  agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All green." } }),
  );
  await waitUntil(() => JSON.stringify(harness.emitted).includes("All green."));
  prompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  stdin.end();
  await running;

  const replies = harness.emitted.filter((line) => line.type === "assistant");
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(1);
  expect(replies).toHaveLength(1);
  expect(JSON.stringify(replies[0]?.message)).not.toContain("All green.All green.");
  expect(harness.transcriptLines.filter((line) => line.includes("All green."))).toHaveLength(1);
});
