import { expect, test } from "bun:test";
import { waitUntil } from "./_acp-wait.ts";
import { countingWakeupPort, openDetachHarness } from "./_acp-wakeup-detach-harness.ts";
import { stringField } from "./acp-json.policy.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import { lastUuidOfTranscript } from "./acp-transcript.policy.ts";

/*
 * Verifies `WakeupCoordinator.detachLive()` when `agy` dies during an active unsolicited self-turn:
 * emits the turn's `result` (`endTurn`), transitions Desktop to `idle`, marks the session record not busy,
 * and stops the active wakeup watcher cleanly.
 *
 * Also verifies the teardown order of an `agy` that dies while it holds an unsolicited self-turn:
 * wakeup detaches (emitting `result`/`idle` and the owed reply) BEFORE `state.live` is cleared.
 * The failure case, where the watcher's `stop` throws, lives in `acp-wakeup-detach-throw.service.test.ts`.
 */

test("detachDeadAcpSession emits the owed turn's final result and idle even while state.live is set, before teardown clears it", async () => {
  const counter = countingWakeupPort();
  const existingTranscript = [
    JSON.stringify({ type: "user", uuid: "u-prior", message: { role: "user", content: "Prior turn" } }),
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

  expect(state.live).toBeUndefined();
  expect(wakeup.isSelfTurnActive()).toBe(false);
  expect(counter.stops).toHaveLength(1);
  const results = harness.emitted.filter((line) => line.type === "result");
  expect(results).toHaveLength(1);
  const [resultFrame] = results;
  expect(resultFrame?.subtype).toBe("success");
  expect(resultFrame?.user_message_uuid).toBeNull();
  expect(resultFrame?.stop_reason).toBe("end_turn");
  expect(resultFrame?.is_error).toBe(false);
  const stateChanges = harness.emitted
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
  expect(stateChanges).toEqual(["running", "idle"]);
  await waitUntil(() => harness.records.at(-1)?.isBusy === false);
  expect(harness.records.at(-1)?.isBusy).toBe(false);
  // The session map's delivery cursor names the closing turn's own reply, which the detach wrote after asking for it.
  await waitUntil(() => harness.sessionMappings.get("claude-sess-prior") !== undefined, "the cursor");
  const reply = harness.transcriptLines.find((line) => line.includes("Unsolicited step from a dying agy."));
  const cursor = lastUuidOfTranscript(reply);
  expect(harness.sessionMappings.get("claude-sess-prior")?.lastSyncedUuid).toBe(cursor);
  // The exit told again, as when the prompt's end and the connection's both say it, ends nothing a second time and
  // leaves the cursor where the one end put it.
  detachDeadAcpSession(state, live.connection);
  await live.drawer.flushTranscript();
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(1);
  expect(harness.sessionMapWrites.map((write) => write.mapping.lastSyncedUuid)).toEqual([cursor]);
  expect(logs.lines.some((line) => line.includes("detach step"))).toBe(false);
});
