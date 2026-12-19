import { expect, test } from "bun:test";
import {
  NEON,
  RESYNC_BOOM,
  refusedWith,
  succeedingOnPlanAgy,
  throwingOnPlanAgy,
} from "./_acp-adopt-helpers.ts";
import { scriptedAgy, startingInTurn, turnResults } from "./_acp-config-scene.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_SESSION_ID,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import { countingWakeupPort, minimalSessionState, openDetachHarness } from "./_acp-wakeup-detach-harness.ts";
import type { AcpConnection } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { openLiveAcpSession } from "./acp-open.service.ts";
import type { OpenedAcpResult } from "./acp-open.types.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { adoptOrRollback, type OpenedSnapshot } from "./acp-session-adopt.service.ts";
import { advanceSessionCursor } from "./acp-session-cursor.service.ts";
import { drainIncomingAcp } from "./acp-session-incoming.service.ts";
import { createWakeupCoordinator } from "./acp-wakeup.service.ts";

/*
 * Regression tests for the adopting generation's delivery-cursor stage: an unsolicited self-turn that completes or
 * fails during a held resync must not be overwritten by adoption (when adoption succeeds it publishes the newest staged cursor,
 * failure keeps the prior durable cursor).
 */

const PRIOR_TRANSCRIPT = [
  JSON.stringify({ type: "user", uuid: "u-old", message: { role: "user", content: "Old turn" } }),
  JSON.stringify({
    type: "user",
    uuid: "u-missed",
    message: { role: "user", content: "UNSENT_TURN_CONTEXT" },
  }),
].join("\n");

const initialMappingsOf = (): Map<string, { agySessionId: string; lastSyncedUuid: string }> =>
  new Map([["desk-1", { agySessionId: ROSTER_SESSION_ID, lastSyncedUuid: "u-old" }]]);

function seedHeldResyncHarness(
  first: ReturnType<typeof succeedingOnPlanAgy> | ReturnType<typeof throwingOnPlanAgy>,
  unsolicitedIdleMs?: number,
): ReturnType<typeof createSessionHarness> {
  const options: Parameters<typeof createSessionHarness>[0] = {
    argv: [`--model=${NEON}`, "--resume=desk-1"],
    agy: first,
    existingTranscript: PRIOR_TRANSCRIPT,
    initialMappings: initialMappingsOf(),
  };
  if (unsolicitedIdleMs !== undefined) {
    return createSessionHarness({ ...options, unsolicitedIdleMs });
  }
  return createSessionHarness(options);
}

const SELF_TURN_IDLE_MS = 5;

/** Opens the resumed session directly, holding the resync, and stages a drawer cursor distinct from the snapshot. */
async function openHeldResyncSession(
  openHeld: PromiseWithResolvers<void>,
  first: ReturnType<typeof succeedingOnPlanAgy>,
): Promise<{
  harness: ReturnType<typeof createSessionHarness>;
  state: ReturnType<typeof minimalSessionState>;
  wakeup: ReturnType<typeof createWakeupCoordinator>;
  live: NonNullable<OpenedAcpResult["live"]>;
  opened: OpenedAcpResult & { readonly live: NonNullable<OpenedAcpResult["live"]> };
}> {
  const harness = seedHeldResyncHarness(first, SELF_TURN_IDLE_MS);
  const state = minimalSessionState(harness.deps);
  const wakeup = createWakeupCoordinator(state);
  state.wakeup = wakeup;
  const openingPromise = openLiveAcpSession(harness.deps, {
    sessionId: state.earlySessionId,
    resumeSessionId: "desk-1",
    hookEnv: {},
    acpServers: [],
    mcpFolderServers: [],
    serverNames: [],
    brief: () => undefined,
    mcp: { applied: [], toolsListedAt: () => undefined },
    currentModel: state.currentModel,
    currentEffort: state.currentEffort,
    permissionMode: state.permissionMode,
    sessionRecord: state.sessionRecord,
    commands: () => [],
    onConnection: (connection: AcpConnection): void => {
      state.openingConnections.add(connection);
      drainIncomingAcp(state, wakeup, connection, []);
    },
  });
  openHeld.resolve();
  const opened = await openingPromise;
  if (opened.live === undefined) {
    throw new Error("expected the session to open");
  }
  state.live = opened.live;
  // The mode control arrives while the open is under way, as it does in the pipeline.
  state.permissionMode = "plan";
  // The drawer cursor at adoption time is distinct from the opening snapshot's "u-missed".
  opened.live.drawer.setParentUuid("u-staged");
  return { harness, state, wakeup, live: opened.live, opened: { ...opened, live: opened.live } };
}

test("an unsolicited self-turn during a held resync leaves its cursor in place when adoption succeeds", async () => {
  const openHeld = Promise.withResolvers<void>();
  const resyncHeld = Promise.withResolvers<void>();
  const selfTurnLine = "UNSOLICITED_SELF_TURN_LINE";
  const first = succeedingOnPlanAgy(openHeld.promise, selfTurnLine, resyncHeld.promise);
  const { harness, state, wakeup, opened } = await openHeldResyncSession(openHeld, first);
  const snapshot: OpenedSnapshot = {
    effectiveMcp: state.lastParsedMcp,
    openedModel: state.currentModel,
    openedEffort: state.currentEffort,
    openedPermissionMode: "default",
  };
  const adoption = adoptOrRollback(state, wakeup, { opened, snapshot, opening: [] });
  // The unsolicited chunk is drawn; the mode resync holds; the self-turn ends on its idle timer and stages the cursor.
  await waitUntil(() => turnResults(harness.emitted).length > 0, "self-turn ends");
  // Map writes are staged for the adopting generation: nothing reached the durable map while adoption is under way.
  expect(harness.sessionMappings.get("desk-1")?.lastSyncedUuid).toBe("u-old");
  expect(harness.sessionMapWrites).toEqual([]);
  resyncHeld.resolve();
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

test("an unsolicited self-turn during a held resync does not advance the map when adoption fails", async () => {
  const openHeld = Promise.withResolvers<void>();
  const resyncHeld = Promise.withResolvers<void>();
  const first = throwingOnPlanAgy(openHeld.promise, {
    resyncHeld: resyncHeld.promise,
    unsolicited: "UNSOLICITED_STEP_BEFORE_FAILURE",
  });
  const second = scriptedAgy();
  const harness = seedHeldResyncHarness(first);
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => first.calls.some((call) => call.method === "session/resume"), "first resume");
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  openHeld.resolve();
  await waitUntil(
    () => first.calls.some((call) => call.method === "session/set_mode" && call.params.modeId === "plan"),
    "held resync",
  );
  resyncHeld.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "adoption fails");
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-1")).toMatchObject(refusedWith(RESYNC_BOOM));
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
    acpServers: [],
    mcpFolderServers: [],
    serverNames: [],
    brief: () => undefined,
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
