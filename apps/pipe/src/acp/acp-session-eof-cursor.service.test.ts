import { expect, test } from "bun:test";
import { waitUntil } from "./_acp-wait.ts";
import { countingWakeupPort, openDetachHarness } from "./_acp-wakeup-detach-harness.ts";
import { closeAcpSession } from "./acp-session-close.service.ts";
import { lastUuidOfTranscript } from "./acp-transcript.policy.ts";

/*
 * The delivery cursor after turns `agy` began on its own: it names the last row the transcript holds once the turn's
 * reply is written, so a resume never hands `agy` its own reply as another model's turn. A reply's row is committed
 * after the turn's end is told, and `closeAcpSession` sets `isClosed` and forgets `live` in the tick it closes the
 * turn that was running. The wakeup-detach scene drives unsolicited self-turns; `closeAcpSession` is the real EOF path.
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

/** The uuid of the transcript row that holds `words`. */
function rowSaying(harness: { readonly transcriptLines: readonly string[] }, words: string): string | null {
  return lastUuidOfTranscript(harness.transcriptLines.find((line) => line.includes(words)));
}

test("the cursor names a self-turn's own reply row, at its end and again when Desktop closes during the next one", async () => {
  const port = countingWakeupPort();
  const { harness, live, state, wakeup } = await openDetachHarness({
    resume: "sess-warm",
    existingTranscript: SEED_TRANSCRIPT,
    port: port.port,
    unsolicitedIdleMs: SELF_TURN_IDLE_MS,
  });
  const cursor = (): string | null | undefined => harness.sessionMappings.get("sess-warm")?.lastSyncedUuid;
  // Turn A draws and ends on its own; its reply's row commits after the end is told, and the cursor is that row.
  wakeup.onUnsolicitedUpdate(chunk("Turn A line."));
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"), "turn A ends");
  await waitUntil(() => cursor() !== undefined, "turn A's cursor is written");
  const replyOfA = rowSaying(harness, "Turn A line.");
  expect(replyOfA).toEqual(expect.any(String));
  expect(cursor()).toBe(replyOfA);
  // Turn B begins; Desktop closes the session (EOF) before B's idle timer fires, which ends B and writes its reply.
  wakeup.onUnsolicitedUpdate(chunk("Turn B line."));
  expect(wakeup.isSelfTurnActive()).toBe(true);
  await closeAcpSession(state, { wakeup, inbox: undefined });
  // The cursor asked for while `live` was still held names B's reply, not A's: a resume hands `agy` neither. The
  // close waited for it with the transcript, so it is there once the session has closed.
  const replyOfB = rowSaying(harness, "Turn B line.");
  expect(replyOfB).toEqual(expect.any(String));
  expect(cursor()).toBe(replyOfB);
  // The wakeup closed again ends no turn a second time: each turn's reply was the cursor once, B's last.
  wakeup.detachLive();
  await live.drawer.flushTranscript();
  expect(harness.sessionMapWrites.map((write) => write.mapping.lastSyncedUuid)).toEqual([replyOfA, replyOfB]);
});
