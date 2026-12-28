import { expect, test } from "bun:test";
import { ADOPTION_BOOM, adoptingDeps, NEON, refusedWith } from "./_acp-adopt-helpers.ts";
import { scriptedAgy, startingInTurn, turnResults } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { type FakeAgy, ROSTER_SESSION_ID, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import { countingWakeupPort, minimalSessionState, openDetachHarness } from "./_acp-wakeup-detach-harness.ts";
import type { AcpSessionDeps, AgyConnection, TranscriptStore } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { openLiveAcpSession } from "./acp-open.service.ts";
import type { OpenedAcpResult } from "./acp-open.types.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { adoptOrRollback, type OpenedSnapshot } from "./acp-session-adopt.service.ts";
import { writeSessionCursor } from "./acp-session-cursor.service.ts";
import { drainIncoming } from "./acp-session-incoming.service.ts";
import { lastUuidOfTranscript } from "./acp-transcript.policy.ts";
import { createWakeupCoordinator } from "./acp-wakeup.service.ts";

/*
 * Regression tests for the adopting generation's delivery-cursor stage: an unsolicited self-turn that completes or
 * fails while the adoption waits must not be overwritten by it (when adoption succeeds it publishes the newest staged
 * cursor, failure keeps the prior durable cursor). A cursor waits for its turn's rows to be written, so the row of
 * that turn's reply may reach the transcript only after the adoption has ended: the cursor then goes to the durable
 * map of an adoption that succeeded, and nowhere after one that failed.
 */

const PRIOR_TRANSCRIPT = [
  JSON.stringify({ type: "user", uuid: "u-old", message: { role: "user", content: "Old turn" } }),
  JSON.stringify({
    type: "user",
    uuid: "u-missed",
    message: { role: "user", content: "UNSENT_TURN_CONTEXT" },
  }),
].join("\n");

const SELF_TURN_IDLE_MS = 5;
const SELF_TURN_LINE = "UNSOLICITED_SELF_TURN_LINE";

function resumedHarness(agy: FakeAgy): ReturnType<typeof createSessionHarness> {
  const mapping = { agySessionId: ROSTER_SESSION_ID, lastSyncedUuid: "u-old", hasPinnedServers: false };
  return createSessionHarness({
    argv: [`--model=${NEON}`, "--resume=desk-1"],
    agy,
    existingTranscript: PRIOR_TRANSCRIPT,
    initialMappings: new Map([["desk-1", mapping]]),
    unsolicitedIdleMs: SELF_TURN_IDLE_MS,
  });
}

/** `agy` says something nobody asked it for. */
function sayUnasked(agy: FakeAgy, text: string): void {
  agy.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
}

/** Opens the resumed session directly, and stages a drawer cursor distinct from the snapshot. */
async function openResumed(deps: AcpSessionDeps): Promise<{
  state: ReturnType<typeof minimalSessionState>;
  wakeup: ReturnType<typeof createWakeupCoordinator>;
  opened: OpenedAcpResult & { readonly live: NonNullable<OpenedAcpResult["live"]> };
}> {
  const state = minimalSessionState(deps);
  const wakeup = createWakeupCoordinator(state);
  state.wakeup = wakeup;
  const opened = await openLiveAcpSession(deps, {
    sessionId: state.earlySessionId,
    resumeSessionId: "desk-1",
    hookEnv: {},
    mcpFolderServers: [],
    serverNames: [],
    startSettings: () => ({}),
    cwd: () => "/workspace/project",
    brief: () => undefined,
    toGive: (): ReadonlySet<string> => new Set(),
    mcp: { applied: [], toolsListedAt: () => undefined },
    currentModel: state.currentModel,
    currentEffort: state.currentEffort,
    permissionMode: state.permissionMode,
    sessionRecord: state.sessionRecord,
    commands: () => [],
    onConnection: (connection: AgyConnection): void => {
      state.openingConnections.add(connection);
      drainIncoming(state, wakeup, connection);
    },
  });
  if (opened.live === undefined) {
    throw new Error("expected the session to open");
  }
  state.live = opened.live;
  // The drawer cursor at adoption time is distinct from the opening snapshot's "u-missed".
  opened.live.drawer.setParentUuid("u-staged");
  return { state, wakeup, opened: { ...opened, live: opened.live } };
}

/** `deps` over a transcript that appends the row saying `words` only once `released`, as a slow disk would. */
function withLateRow(
  deps: AcpSessionDeps,
  row: { readonly words: string; readonly released: Promise<void> },
): AcpSessionDeps {
  return {
    ...deps,
    openTranscript: (sessionId: string): TranscriptStore => {
      const store = deps.openTranscript(sessionId);
      return {
        readExisting: (): Promise<string | undefined> => store.readExisting(),
        appendLine: async (line: string, options?: { readonly isRequired?: boolean }): Promise<void> => {
          if (line.includes(row.words)) {
            await row.released;
          }
          await store.appendLine(line, options);
        },
      };
    },
  };
}

interface AdoptionScene {
  readonly harness: ReturnType<typeof createSessionHarness>;
  /** Lets the waiting adoption go on, and settles as it does. */
  adopt(): Promise<void>;
  /** Lets the self-turn's reply reach the transcript, where it was held back. */
  landReply(): void;
}

/**
 * A resumed session whose adoption waits, and then succeeds only if `isTaken`, while `agy` says something unasked
 * and that turn ends. With `isReplyLate` the turn's reply reaches the transcript only at `landReply`.
 */
async function selfTurnDuringAdoption(how: {
  readonly isTaken: boolean;
  readonly isReplyLate: boolean;
}): Promise<AdoptionScene> {
  const held = Promise.withResolvers<void>();
  const landed = Promise.withResolvers<void>();
  if (!how.isReplyLate) {
    landed.resolve();
  }
  const agy = scriptedAgy();
  const harness = resumedHarness(agy);
  const slow = withLateRow(harness.deps, { words: SELF_TURN_LINE, released: landed.promise });
  const deps = adoptingDeps(slow, {
    held: held.promise,
    isTaken: how.isTaken,
    onReached: () => sayUnasked(agy, SELF_TURN_LINE),
  });
  const { state, wakeup, opened } = await openResumed(deps);
  const snapshot: OpenedSnapshot = {
    effectiveMcp: state.lastParsedMcp,
    openedModel: state.currentModel,
    openedEffort: state.currentEffort,
  };
  const adoption = adoptOrRollback(state, wakeup, { opened, snapshot });
  // The unsolicited chunk is drawn; the adoption waits; the self-turn ends on its idle timer and asks for its cursor.
  await waitUntil(() => turnResults(harness.emitted).length > 0, "self-turn ends");
  const adopt = async (): Promise<void> => {
    held.resolve();
    await adoption;
  };
  return { harness, adopt, landReply: landed.resolve };
}

/** The uuid of the transcript row holding the self-turn's reply, once it is there. */
function replyRowOf(harness: ReturnType<typeof createSessionHarness>): string | null {
  return lastUuidOfTranscript(harness.transcriptLines.find((line) => line.includes(SELF_TURN_LINE)));
}

test("an unsolicited self-turn while the adoption waits leaves its cursor in place when adoption succeeds", async () => {
  // The turn's reply is in the transcript before the adoption publishes, or reaches it only after: a slow append.
  for (const isReplyLate of [false, true]) {
    const { harness, adopt, landReply } = await selfTurnDuringAdoption({ isTaken: true, isReplyLate });
    const cursor = (): string | null | undefined => harness.sessionMappings.get("desk-1")?.lastSyncedUuid;
    // Map writes are staged for the adopting generation: nothing reached the durable map while adoption is under way.
    expect(cursor()).toBe("u-old");
    expect(harness.sessionMapWrites).toEqual([]);
    await adopt();
    expect(replyRowOf(harness) !== null).toBe(!isReplyLate);
    landReply();
    // The self-turn's cursor is its own reply's row, so a resume hands `agy` nothing it said itself: published by the
    // adoption when the row was written in time, and written to the map by the turn itself when it came after.
    await waitUntil(() => cursor() === replyRowOf(harness), "the reply's row being the cursor");
    const written = harness.sessionMapWrites.filter((write) => write.mapping.lastSyncedUuid === cursor());
    expect(written).toHaveLength(1);
    // Desktop saw the self-turn end with idle.
    const stateChanges = harness.emitted
      .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
      .map((line) => stringField(line, "state"));
    expect(stateChanges).toContain("idle");
  }
});

test("an unsolicited self-turn while the adoption waits does not advance the map when adoption fails", async () => {
  const held = Promise.withResolvers<void>();
  const first = scriptedAgy();
  const second = scriptedAgy();
  const harness = resumedHarness(first);
  const stdin = createLineStream();
  const deps = adoptingDeps(startingInTurn(harness, [first, second]), {
    held: held.promise,
    onReached: () => sayUnasked(first, "UNSOLICITED_STEP_BEFORE_FAILURE"),
  });
  const running = runAcpSession(deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => turnResults(harness.emitted).length > 0, "self-turn ends");
  held.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "adoption fails");
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-1")).toMatchObject(refusedWith(ADOPTION_BOOM));
  // The failed adoption did not advance the durable cursor: A can still be delivered on retry.
  expect(harness.sessionMappings.get("desk-1")?.lastSyncedUuid).toBe("u-old");

  // Late: the turn's reply reaches the transcript only after the adoption failed. The cursor that waited for it is
  // dropped with the adoption, and neither staged nor written.
  const late = await selfTurnDuringAdoption({ isTaken: false, isReplyLate: true });
  await expect(late.adopt()).rejects.toThrow(ADOPTION_BOOM);
  expect(replyRowOf(late.harness)).toBeNull();
  late.landReply();
  await waitUntil(() => replyRowOf(late.harness) !== null, "the late reply's row");
  expect(late.harness.sessionMappings.get("desk-1")?.lastSyncedUuid).toBe("u-old");
  expect(late.harness.sessionMapWrites).toEqual([]);
});

test("a late cursor write from a discarded generation does not advance the durable map", async () => {
  const counter = countingWakeupPort();
  const { harness, state, live } = await openDetachHarness({ port: counter.port });
  // Rollback cleared live and discarded the stage: a cursor that generation asks for late is dropped.
  state.live = undefined;
  writeSessionCursor(state, live);
  await live.drawer.flushTranscript();
  expect(harness.sessionMapWrites).toEqual([]);
  // A new generation is adopting: its stage is active; the old generation's late cursor is dropped,
  // and the adopting generation's is staged, not written to the durable map.
  const reopened = await openLiveAcpSession(harness.deps, {
    sessionId: state.earlySessionId,
    hookEnv: {},
    mcpFolderServers: [],
    serverNames: [],
    startSettings: () => ({}),
    cwd: () => "/workspace/project",
    brief: () => undefined,
    toGive: (): ReadonlySet<string> => new Set(),
    mcp: { applied: [], toolsListedAt: () => undefined },
    currentModel: state.currentModel,
    currentEffort: state.currentEffort,
    permissionMode: state.permissionMode,
    sessionRecord: state.sessionRecord,
    commands: () => [],
    onConnection: (): void => undefined,
  });
  if (reopened.live === undefined) {
    throw new Error("expected the second session to open");
  }
  const adopting = reopened.live;
  state.live = adopting;
  state.sessionMapStage = { live: adopting, latest: undefined, isPublished: false };
  writeSessionCursor(state, live);
  await live.drawer.flushTranscript();
  expect(harness.sessionMapWrites).toEqual([]);
  expect(state.sessionMapStage?.latest).toBeUndefined();
  // Asked in the tick its row is queued, the adopting generation's cursor is staged at that row once it is written.
  const written = adopting.drawer.persistUser("u-adopting", { role: "user", content: "Staged turn" });
  writeSessionCursor(state, adopting);
  await written;
  await adopting.drawer.flushTranscript();
  expect(harness.sessionMapWrites).toEqual([]);
  expect(state.sessionMapStage?.latest?.lastSyncedUuid).toBe("u-adopting");
});
