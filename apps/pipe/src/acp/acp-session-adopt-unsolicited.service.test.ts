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
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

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

test("an unsolicited self-turn during a held resync leaves its cursor in place when adoption succeeds", async () => {
  const openHeld = Promise.withResolvers<void>();
  const resyncHeld = Promise.withResolvers<void>();
  const selfTurnLine = "UNSOLICITED_SELF_TURN_LINE";
  const first = succeedingOnPlanAgy(openHeld.promise, selfTurnLine, resyncHeld.promise);
  const second = scriptedAgy();
  const harness = seedHeldResyncHarness(first, SELF_TURN_IDLE_MS);
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => first.calls.some((call) => call.method === "session/resume"), "first resume");
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  // Let the open proceed; the mode resync then emits the unsolicited line and holds.
  openHeld.resolve();
  await waitUntil(
    () => first.calls.some((call) => call.method === "session/set_mode" && call.params.modeId === "plan"),
    "held resync",
  );
  // The unsolicited chunk is drawn; with a 5ms unsolicited-idle window its turn ends on its own.
  await waitUntil(() => turnResults(harness.emitted).length > 0, "self-turn ends");
  // Map writes are staged for the adopting generation: the cursor is not advanced while adoption is under way.
  expect(harness.sessionMappings.get("desk-1")?.lastSyncedUuid).toBe("u-old");
  resyncHeld.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "adoption completes");
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-1")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "mode-1")).toMatchObject({ response: { subtype: "success" } });
  // The newer cursor the completed self-turn wrote is published; adoption did not rewind it or keep the old one.
  const published = harness.sessionMappings.get("desk-1")?.lastSyncedUuid;
  expect(published).toBeDefined();
  expect(published).not.toBe("u-old");
  expect(published).not.toBe("u-behind");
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
