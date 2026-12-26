import { expect, test } from "bun:test";
import { ADOPTION_BOOM, adoptingDeps, NEON, refusedWith } from "./_acp-adopt-helpers.ts";
import { scriptedAgy, startingInTurn, turnResults } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { type FakeAgy, ROSTER_SESSION_ID, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import { countingWakeupPort, minimalSessionState, openDetachHarness } from "./_acp-wakeup-detach-harness.ts";
import type { AcpSessionDeps, AgyConnection } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { openLiveAcpSession } from "./acp-open.service.ts";
import type { OpenedAcpResult } from "./acp-open.types.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { adoptOrRollback, type OpenedSnapshot } from "./acp-session-adopt.service.ts";
import { advanceSessionCursor } from "./acp-session-cursor.service.ts";
import { drainIncoming } from "./acp-session-incoming.service.ts";
import { createWakeupCoordinator } from "./acp-wakeup.service.ts";

/*
 * Regression tests for the adopting generation's delivery-cursor stage: an unsolicited self-turn that completes or
 * fails while the adoption waits must not be overwritten by it (when adoption succeeds it publishes the newest staged
 * cursor, failure keeps the prior durable cursor).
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

test("an unsolicited self-turn while the adoption waits leaves its cursor in place when adoption succeeds", async () => {
  const held = Promise.withResolvers<void>();
  const agy = scriptedAgy();
  const harness = resumedHarness(agy);
  const deps = adoptingDeps(harness.deps, {
    held: held.promise,
    isTaken: true,
    onReached: () => sayUnasked(agy, "UNSOLICITED_SELF_TURN_LINE"),
  });
  const { state, wakeup, opened } = await openResumed(deps);
  const snapshot: OpenedSnapshot = {
    effectiveMcp: state.lastParsedMcp,
    openedModel: state.currentModel,
    openedEffort: state.currentEffort,
  };
  const adoption = adoptOrRollback(state, wakeup, { opened, snapshot });
  // The unsolicited chunk is drawn; the adoption waits; the self-turn ends on its idle timer and stages the cursor.
  await waitUntil(() => turnResults(harness.emitted).length > 0, "self-turn ends");
  // Map writes are staged for the adopting generation: nothing reached the durable map while adoption is under way.
  expect(harness.sessionMappings.get("desk-1")?.lastSyncedUuid).toBe("u-old");
  expect(harness.sessionMapWrites).toEqual([]);
  held.resolve();
  await adoption;
  // The exact cursor the self-turn staged is published; adoption neither rewound nor re-published the opening entry.
  expect(harness.sessionMappings.get("desk-1")?.lastSyncedUuid).toBe("u-staged");
  expect(
    harness.sessionMapWrites.filter((write) => write.mapping.lastSyncedUuid === "u-staged"),
  ).toHaveLength(1);
  // Desktop saw the self-turn end with idle.
  const stateChanges = harness.emitted
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
  expect(stateChanges).toContain("idle");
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
});

test("a late cursor write from a discarded generation does not advance the durable map", async () => {
  const counter = countingWakeupPort();
  const { harness, state, live } = await openDetachHarness({ port: counter.port });
  // Rollback cleared live and discarded the stage: a late write from that generation is dropped.
  state.live = undefined;
  await advanceSessionCursor(state, live);
  expect(harness.sessionMapWrites).toEqual([]);
  // A new generation is adopting: its stage is active; the old generation's late write is dropped,
  // and the adopting generation's write is staged, not written to the durable map.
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
  state.sessionMapStage = { live: adopting, latest: undefined };
  await advanceSessionCursor(state, live);
  expect(harness.sessionMapWrites).toEqual([]);
  expect(state.sessionMapStage?.latest).toBeUndefined();
  await advanceSessionCursor(state, adopting);
  expect(harness.sessionMapWrites).toEqual([]);
  expect(state.sessionMapStage?.latest?.lastSyncedUuid).toBe(adopting.drawer.parentUuid);
});
