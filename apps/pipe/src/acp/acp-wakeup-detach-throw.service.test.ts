import { expect, test } from "bun:test";
import { waitUntil } from "./_acp-wait.ts";
import { openDetachHarness, throwingWakeupPort } from "./_acp-wakeup-detach-harness.ts";
import { stringField } from "./acp-json.policy.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import { lastUuidOfTranscript } from "./acp-transcript.policy.ts";

/*
 * Verifies that an `agy` which dies holding an unsolicited self-turn still completes its teardown when the wakeup
 * watcher's `stop` throws: the failure is logged, `state.live` clears, the record is marked not busy, and the
 * agent edge is told it closed. `detachLive` detaches wakeup before clearing `state.live`; the throw must not
 * skip the rest of teardown.
 */

test("detachLive throwing (the watcher's stop) is logged, state.live still clears, and teardown still runs", async () => {
  const failure = new Error("watcher stop exploded");
  const counter = throwingWakeupPort(failure);
  const existingTranscript = [
    JSON.stringify({
      type: "assistant",
      uuid: "a-1",
      message: { role: "assistant", content: [{ type: "text", text: "Prior answer" }] },
    }),
  ].join("\n");
  const { harness, state, wakeup, logs, live } = await openDetachHarness({
    resume: "claude-sess-prior",
    existingTranscript,
    port: counter.port,
  });

  detachDeadAcpSession(state, live.connection);

  // The real detachLiveWakeup ran: the unsolicited self-turn closed and Desktop got result and idle, before the
  // watcher's stop threw.
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(1);
  const stateChanges = harness.emitted
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
  expect(stateChanges).toContain("idle");
  // The watcher's stop was attempted and threw; the detach-step failure was logged, not rethrown.
  expect(counter.stops).toHaveLength(1);
  expect(
    logs.lines.some(
      (line) => line.includes("detach step (detach wakeup) failed") && line.includes("watcher stop exploded"),
    ),
  ).toBe(true);
  // Rest of teardown still ran: the agent edge is told it closed, the record is not busy, live is cleared, and
  // the session map's cursor still names the closing turn's own reply.
  expect(
    harness.emitted.some((line) => stringField(line, "content")?.includes("closed unexpectedly") === true),
  ).toBe(true);
  await waitUntil(() => harness.records.at(-1)?.isBusy === false);
  expect(harness.records.at(-1)?.isBusy).toBe(false);
  expect(state.live).toBeUndefined();
  expect(wakeup.isSelfTurnActive()).toBe(false);
  await waitUntil(() => harness.sessionMappings.get("claude-sess-prior") !== undefined, "the cursor");
  const reply = harness.transcriptLines.find((line) => line.includes("Unsolicited step from a dying agy."));
  expect(harness.sessionMappings.get("claude-sess-prior")?.lastSyncedUuid).toBe(lastUuidOfTranscript(reply));
});
