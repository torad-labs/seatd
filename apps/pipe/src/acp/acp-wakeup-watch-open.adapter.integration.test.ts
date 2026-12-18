import { expect, test } from "bun:test";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import type { AgyState, TranscriptWatch } from "../adapters/agy-state/agy-state.adapter.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/*
 * The directory watch a transcript watcher holds on `agy`'s transcript: one at a time however many looks it makes, and
 * none once it is stopped, so a session that goes on for days never accumulates watches on a folder.
 */

const LONG_POLL_MS = 60_000;
const LOOKS = 3;

test("a watcher holds one directory watch however many looks it makes, and none once it is stopped", async () => {
  const root = `/tmp/seatd-wakeup-open-${crypto.randomUUID()}`;
  const sessionId = "conv-open";
  await Bun.write(
    `${fixtureBrainOf(root)}/${sessionId}/.system_generated/logs/transcript.jsonl`,
    `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Old" })}\n`,
  );
  const files = createTranslatorAgyState(root, "session");
  let open = 0;
  const agy: AgyState = {
    ...files,
    watchTranscript: async (
      id: string,
      callbacks: Parameters<AgyState["watchTranscript"]>[1],
    ): Promise<TranscriptWatch | undefined> => {
      const watch = await files.watchTranscript(id, callbacks);
      if (watch === undefined) {
        return undefined;
      }
      let isOpen = true;
      open += 1;
      return {
        close: (): void => {
          if (isOpen) {
            isOpen = false;
            open -= 1;
          }
          watch.close();
        },
      };
    },
  };
  const watcher = createWakeupWatchPort(agy, { pollMs: LONG_POLL_MS }).watch({
    agySessionId: sessionId,
    onStep: (): void => undefined,
  });
  try {
    await watcher.resumeFromEnd();
    for (let look = 0; look < LOOKS; look += 1) {
      await watcher.pollNow?.();
    }
    expect(open).toBe(1);
  } finally {
    watcher.stop();
    await Bun.$`rm -rf ${root}`.quiet();
  }
  expect(open).toBe(0);
});
