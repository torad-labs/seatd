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
 * A transcript of a finished subagent stays in the brain and matches the prompt of a later spawn. On a conversation
 * this process has not watched from its start (one resumed after `agy` was replaced), a child can have finished
 * before any scan named it, so no memory of followed transcripts can exclude it: the spawn follows only the
 * conversation `agy` names for it. What a spawn draws is presentation; only that name lets Desktop stop it.
 */

const FINISHED = "11111111-1111-4111-8111-111111111111";
const UNSEEN = "33333333-3333-4333-8333-333333333333";
const OWN = "44444444-4444-4444-8444-444444444444";
const FINISHED_STEP = "Finished sibling step";
const UNSEEN_STEP = "Unseen sibling step";
const OWN_STEP = "Own spawn step";
/** Longer than the file system tells two writes apart by, so the later write is the newer file. */
const MTIME_GAP_MS = 25;
const SETTLE_POLLS = 8;
/** Polls enough that discovery, had it been allowed to choose, would have drawn before the name arrives. */
const SETTLE_MS: number = SETTLE_POLLS * POLL_MS;

/** One connection's drawer, with the frames Desktop would read from it. */
interface Connection {
  readonly drawer: TurnDrawer;
  readonly frames: JsonRecord[];
}

function connectionOver(port: SubagentWatchPort, isResumedConversation: boolean): Connection {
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
    isResumedConversation,
  });
  drawer.beginTurn({ model: "test", isSilent: false });
  return { drawer, frames };
}

function progressOf(connection: Connection, summary: string): JsonRecord[] {
  return connection.frames.filter((line) => line.subtype === "task_progress" && line.summary === summary);
}

function namedBy(toolCallId: string, conversationId: string): JsonRecord {
  return {
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: "in_progress",
    rawOutput: { conversationId },
  };
}

test("a spawn on the original connection does not take the transcript of a sibling that already finished", async () => {
  await using fixture = subagentFixture();
  const port = createSubagentWatchPort(createTranslatorAgyState(fixture.home, "session"), {
    pollMs: POLL_MS,
  });
  const connection = connectionOver(port, false);
  try {
    await writeReview(fixture.brain, FINISHED, FINISHED_STEP);
    connection.drawer.onUpdate(spawnForReview("a"), "driver");
    await waitFor(() => progressOf(connection, FINISHED_STEP).length > 0);
    expect(progressOf(connection, FINISHED_STEP)).toHaveLength(1);
    connection.drawer.completeExternalTask("a", { status: "completed", summary: "Done" });

    // The finished sibling's transcript is the newest: discovery that still saw it would choose it first.
    await writeReview(fixture.brain, OWN, OWN_STEP);
    await Bun.sleep(MTIME_GAP_MS);
    await writeReview(fixture.brain, FINISHED, FINISHED_STEP);
    connection.drawer.onUpdate(spawnForReview("b"), "driver");
    await waitFor(() => progressOf(connection, OWN_STEP).length > 0);

    expect(progressOf(connection, FINISHED_STEP)).toHaveLength(1);
    expect(progressOf(connection, OWN_STEP)).toHaveLength(1);
  } finally {
    connection.drawer.close();
  }
});

test("a replaced connection's spawn draws nothing of a sibling that finished unseen, and follows the conversation agy names", async () => {
  await using fixture = subagentFixture();
  const port = createSubagentWatchPort(createTranslatorAgyState(fixture.home, "session"), {
    pollMs: POLL_MS,
  });
  // The old connection's child finished before any scan found it: nothing in this process knows its conversation.
  await writeReview(fixture.brain, OWN, OWN_STEP);
  await Bun.sleep(MTIME_GAP_MS);
  await writeReview(fixture.brain, UNSEEN, UNSEEN_STEP);
  const next = connectionOver(port, true);
  try {
    next.drawer.onUpdate(spawnForReview("a"), "driver");
    const row = String(next.frames.find((line) => line.subtype === "task_started")?.task_id);
    // A transcript match is no name: the row cannot be stopped through any conversation yet.
    expect(next.drawer.taskToStop(row)).toEqual({ kind: "subagent", taskId: "a", conversationId: undefined });
    await Bun.sleep(SETTLE_MS);
    expect(progressOf(next, UNSEEN_STEP)).toEqual([]);
    expect(progressOf(next, OWN_STEP)).toEqual([]);

    next.drawer.onUpdate(namedBy("a", OWN), "driver");
    await waitFor(() => progressOf(next, OWN_STEP).length > 0);

    expect(progressOf(next, OWN_STEP).map((line) => line.task_id)).toEqual([row]);
    expect(progressOf(next, UNSEEN_STEP)).toEqual([]);
    expect(next.drawer.taskToStop(row)).toEqual({ kind: "subagent", taskId: "a", conversationId: OWN });
  } finally {
    next.drawer.close();
  }
});
