import { expect, test } from "bun:test";
import { POLL_MS, spawnForReview, subagentFixture, writeReview } from "./_acp-subagent-watch-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, SubagentWatchPort } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";
import { createTurnDrawer, type TurnDrawer } from "./acp-turn.service.ts";

/*
 * A transcript of a finished subagent stays in the brain and matches the prompt of a later spawn. The connection that
 * followed it remembers that it was another spawn's, so the later spawn draws its own. What a connection opened on a
 * resumed conversation draws, which has no such memory, is in `acp-subagent-resume.adapter.integration.test.ts`.
 */

const FINISHED = "11111111-1111-4111-8111-111111111111";
const OWN = "44444444-4444-4444-8444-444444444444";
const FINISHED_STEP = "Finished sibling step";
const OWN_STEP = "Own spawn step";
/** Longer than the file system tells two writes apart by, so the later write is the newer file. */
const MTIME_GAP_MS = 25;

/** One connection's drawer, with the frames Desktop would read from it. */
interface Connection {
  readonly drawer: TurnDrawer;
  readonly frames: JsonRecord[];
}

function connectionOver(port: SubagentWatchPort): Connection {
  const frames: JsonRecord[] = [];
  const drawer = createTurnDrawer({
    owner: { sessionId: "desk", cwd: "/repo", version: "1", entrypoint: "claude-desktop" },
    parentSessionId: "parent",
    now: Date.now,
    uuid: () => crypto.randomUUID(),
    newTaskRowId: () => `row-${crypto.randomUUID()}`,
    writeLine: (line: JsonRecord): void => {
      frames.push(line);
    },
    transcript: { readExisting: () => Promise.resolve(undefined), appendLine: () => Promise.resolve() },
    subagentWatch: port,
  });
  drawer.beginTurn({ model: "test", isSilent: false });
  return { drawer, frames };
}

function progressOf(connection: Connection, summary: string): JsonRecord[] {
  return connection.frames.filter((line) => line.subtype === "task_progress" && line.summary === summary);
}

test("a spawn on the original connection does not take the transcript of a sibling that already finished", async () => {
  await using fixture = subagentFixture();
  const port = createSubagentWatchPort(createTranslatorAgyState(fixture.home), {
    pollMs: POLL_MS,
  });
  const connection = connectionOver(port);
  try {
    await writeReview(fixture.brain, FINISHED, FINISHED_STEP);
    connection.drawer.onUpdate(spawnForReview("a"), "driver");
    await waitUntil(() => progressOf(connection, FINISHED_STEP).length > 0, "the first spawn's progress");
    expect(progressOf(connection, FINISHED_STEP)).toHaveLength(1);
    connection.drawer.completeExternalTask("a", { status: "completed", summary: "Done" });

    // The finished sibling's transcript is the newest: discovery that still saw it would choose it first.
    await writeReview(fixture.brain, OWN, OWN_STEP);
    await Bun.sleep(MTIME_GAP_MS);
    await writeReview(fixture.brain, FINISHED, FINISHED_STEP);
    connection.drawer.onUpdate(spawnForReview("b"), "driver");
    await waitUntil(() => progressOf(connection, OWN_STEP).length > 0, "the later spawn's progress");

    expect(progressOf(connection, FINISHED_STEP)).toHaveLength(1);
    expect(progressOf(connection, OWN_STEP)).toHaveLength(1);
  } finally {
    connection.drawer.close();
  }
});
