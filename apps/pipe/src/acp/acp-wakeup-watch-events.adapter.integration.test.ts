import { expect, test } from "bun:test";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { WakeupTranscriptStep } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/*
 * That the directory watch alone delivers an `agy` transcript's new lines, an append and an atomic rename over it,
 * with the fallback poll a minute away. Two things on macOS that the watcher's 2 s fallback poll covers in use make
 * this test's shape:
 *
 * - The FSEvents stream starts after `fs.watch` returns, and a write before it is live raises no event, so the test
 *   writes until the watch has delivered a line, and only then measures.
 * - Bun's directory watches in one process drop events while another of them opens or closes: 19 of 40 renames raised
 *   no event with a second watch opening and closing beside the first, none of 40 without (an Apple Silicon Mac,
 *   November 24, 2026). Integration tests in one file run concurrently (`concurrentTestGlob`), so this test has a
 *   file of its own, with no other watch beside it.
 */

const LONG_POLL_MS = 60_000;
const SLEEP_MS = 20;
/** How long a line written while the watch may not be live yet waits for it before another is written: a cadence. */
const LIVE_RETRY_MS = 200;

async function removeTempDir(dir: string): Promise<void> {
  await Bun.$`rm -rf ${dir}`.quiet();
}

/**
 * Appends a line to the transcript, again each `LIVE_RETRY_MS`, until the watch delivers one, and answers the
 * transcript as it then stands. With the fallback poll a minute away, only the watch can deliver it. There is no
 * deadline in it: a watch that never delivers is ended by the test's own timeout, which names this wait first.
 */
async function untilWatchDelivers(
  path: string,
  content: string,
  steps: readonly WakeupTranscriptStep[],
): Promise<string> {
  let written = content;
  let wroteAt = Number.NEGATIVE_INFINITY;
  await waitUntil(
    async () => {
      if (steps.length > 0) {
        return true;
      }
      if (Date.now() - wroteAt >= LIVE_RETRY_MS) {
        written = `${written}${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Is the watch live?" })}\n`;
        await Bun.write(path, written);
        wroteAt = Date.now();
      }
      return false;
    },
    "the watch to deliver a line",
    { pollMs: SLEEP_MS },
  );
  return written;
}

test("delivers appended and atomically replaced lines via fs.watch without waiting for fallback poll", async () => {
  const root = `/tmp/seatd-wakeup-fs-${crypto.randomUUID()}`;
  const dir = `${fixtureBrainOf(root)}/conv-fs/.system_generated/logs`;
  const transcriptPath = `${dir}/transcript.jsonl`;
  const initial = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Seed" })}\n`;
  await Bun.write(transcriptPath, initial);

  const steps: WakeupTranscriptStep[] = [];
  const watcher = createWakeupWatchPort(createTranslatorAgyState(root, "session"), {
    pollMs: LONG_POLL_MS,
  }).watch({
    agySessionId: "conv-fs",
    onStep: (step: WakeupTranscriptStep): void => {
      steps.push(step);
    },
  });
  try {
    await watcher.resumeFromEnd();
    const written = await untilWatchDelivers(transcriptPath, initial, steps);
    const seen = steps.length;
    await Bun.write(
      transcriptPath,
      `${written}${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Pushed via fs.watch" })}\n`,
    );
    await waitUntil(() => steps.length === seen + 1, "the line appended to the transcript", {
      pollMs: SLEEP_MS,
    });
    expect(steps[seen]).toMatchObject({ kind: "planner", content: "Pushed via fs.watch" });

    const tmpPath = `${dir}/transcript.jsonl.tmp`;
    await Bun.write(
      tmpPath,
      `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "After atomic rename" })}\n`,
    );
    await Bun.$`mv -f ${tmpPath} ${transcriptPath}`.quiet();
    await waitUntil(() => steps.length === seen + 2, "the line of the atomic rename", {
      pollMs: SLEEP_MS,
    });
    expect(steps[seen + 1]).toMatchObject({ kind: "planner", content: "After atomic rename" });
  } finally {
    watcher.stop();
    await removeTempDir(root);
  }
});
