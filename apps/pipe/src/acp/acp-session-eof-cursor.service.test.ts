import { expect, test } from "bun:test";
import { waitUntil } from "./_acp-wait.ts";
import { countingWakeupPort, openDetachHarness } from "./_acp-wakeup-detach-harness.ts";
import { closeAcpSession } from "./acp-session-close.service.ts";

/*
 * EOF regression for the delivery cursor: `closeAcpSession` sets `isClosed` before closing the wakeup, and the
 * closing self-turn's cursor write must still land — Desktop's warm resume must not replay a turn that committed
 * before the close. The wakeup-detach scene drives unsolicited self-turns; `closeAcpSession` is the real EOF path.
 */

const SEED_TRANSCRIPT = [
  JSON.stringify({ type: "user", uuid: "u-seed", message: { role: "user", content: "Seed" } }),
].join("\n");

const SELF_TURN_IDLE_MS = 5;

function chunk(text: string): {
  readonly sessionUpdate: string;
  readonly content: { readonly type: string; readonly text: string };
} {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

test("Desktop closing during an unsolicited turn holds the prior turn's committed cursor", async () => {
  const port = countingWakeupPort();
  const { harness, live, state, wakeup } = await openDetachHarness({
    resume: "sess-warm",
    existingTranscript: SEED_TRANSCRIPT,
    port: port.port,
    unsolicitedIdleMs: SELF_TURN_IDLE_MS,
  });
  // Turn A draws and ends; its assistant transcript line commits asynchronously, advancing the drawer cursor.
  wakeup.onUnsolicitedAcpUpdate(chunk("Turn A line."));
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"), "turn A ends");
  await waitUntil(() => live.drawer.parentUuid !== "u-seed", "turn A commit");
  const committedAfterA = live.drawer.parentUuid;
  expect(committedAfterA).toBeDefined();
  expect(committedAfterA).not.toBe("u-seed");
  // Turn B begins; Desktop closes the session (EOF) before B's idle timer fires.
  wakeup.onUnsolicitedAcpUpdate(chunk("Turn B line."));
  expect(wakeup.isSelfTurnActive()).toBe(true);
  await closeAcpSession(state, { wakeup, inbox: undefined });
  // The teardown publishes A's committed UUID: warm resume does not replay turn A.
  expect(harness.sessionMappings.get("sess-warm")?.lastSyncedUuid).toBe(committedAfterA);
});

test("Desktop closing during the active self-turn itself still issues the teardown cursor write", async () => {
  const port = countingWakeupPort();
  const { harness, state, wakeup } = await openDetachHarness({
    resume: "sess-warm",
    existingTranscript: SEED_TRANSCRIPT,
    port: port.port,
    unsolicitedIdleMs: 60_000,
  });
  wakeup.onUnsolicitedAcpUpdate(chunk("Turn A line."));
  expect(wakeup.isSelfTurnActive()).toBe(true);
  await closeAcpSession(state, { wakeup, inbox: undefined });
  // The teardown's write lands; it carries the pre-flush cursor, since this turn's commit queues during close.
  expect(harness.sessionMappings.get("sess-warm")?.lastSyncedUuid).toBeDefined();
});
