import { expect, test } from "bun:test";
import {
  POLL_MS,
  spawnForReview,
  subagentFixture,
  waitFor,
  writeReview,
} from "./_acp-subagent-watch-scene.ts";
import type { JsonRecord, SubagentWatchPort } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";
import { createTurnDrawer, type TurnDrawer } from "./acp-turn.service.ts";

/*
 * The connection `agy` is spoken to on is replaced while subagents of the old one have finished or run on. Their
 * transcripts stay in the brain, and the new connection's drawer starts with no memory of them: a spawn of the same
 * prompt must not draw their progress again under its own row, and what a spawn draws is presentation, never a
 * conversation Desktop can cancel.
 */

const FINISHED = "11111111-1111-4111-8111-111111111111";
const RUNNING = "33333333-3333-4333-8333-333333333333";
const NEW_SPAWN = "44444444-4444-4444-8444-444444444444";
const FINISHED_STEP = "Finished sibling step";
const RUNNING_STEP = "Running sibling step";
const NEW_STEP = "New spawn step";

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

function progressOf(frames: readonly JsonRecord[], summary: string): JsonRecord[] {
  return frames.filter((line) => line.subtype === "task_progress" && line.summary === summary);
}

/** A reviewer `agy` named and that finished, and one it did not name that runs on; both drew progress. */
async function siblingsOf(connection: Connection, brain: string): Promise<void> {
  await writeReview(brain, FINISHED, FINISHED_STEP);
  connection.drawer.onUpdate(spawnForReview("a"), "acp");
  connection.drawer.onUpdate(
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "a",
      status: "in_progress",
      rawOutput: { conversationId: FINISHED },
    },
    "acp",
  );
  await waitFor(() => progressOf(connection.frames, FINISHED_STEP).length > 0);
  connection.drawer.completeExternalTask(FINISHED, { status: "completed", summary: "Done" });
  await writeReview(brain, RUNNING, RUNNING_STEP);
  connection.drawer.onUpdate(spawnForReview("b"), "acp");
  await waitFor(() => progressOf(connection.frames, RUNNING_STEP).length > 0);
}

test("a connection replaced after one sibling finished and another ran on does not draw their progress again under a new spawn", async () => {
  await using fixture = subagentFixture();
  const port = createSubagentWatchPort(createTranslatorAgyState(fixture.home, "session"), {
    pollMs: POLL_MS,
  });
  const old = connectionOver(port);
  const next = connectionOver(port);
  try {
    // Old siblings write later than the fresh candidate, so an unfiltered scan prefers their progress.
    await writeReview(fixture.brain, NEW_SPAWN, NEW_STEP);
    await siblingsOf(old, fixture.brain);
    expect(progressOf(old.frames, FINISHED_STEP)).toHaveLength(1);
    expect(progressOf(old.frames, RUNNING_STEP)).toHaveLength(1);
    old.drawer.close();

    next.drawer.onUpdate(spawnForReview("a"), "acp");
    await waitFor(() => progressOf(next.frames, NEW_STEP).length > 0);

    const row = next.frames.find((line) => line.subtype === "task_started")?.task_id;
    expect(progressOf(next.frames, NEW_STEP).map((line) => line.task_id)).toEqual([row]);
    expect(progressOf(next.frames, FINISHED_STEP)).toEqual([]);
    expect(progressOf(next.frames, RUNNING_STEP)).toEqual([]);
    // Drawn from a transcript match alone, the row has no conversation Desktop's stop could cancel.
    expect(next.drawer.taskToStop(String(row))).toEqual({
      kind: "subagent",
      taskId: "a",
      conversationId: undefined,
    });
  } finally {
    old.drawer.close();
    next.drawer.close();
  }
});
