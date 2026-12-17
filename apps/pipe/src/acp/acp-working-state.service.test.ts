import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { backgroundTheSuite, createSteerableAgy, startTurn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A session's working state is told twice: to Claude Desktop in `session_state_changed` frames, and to seatd's daemon
 * and every peer in the session record. While `agy` answers a prompt both say working, whatever else began or ended
 * around the prompt: a turn `agy` started on its own, or an `agy` that died and was started again.
 */

const SETTLE_MS = 20;
/** The report of a background task of `agy`'s, which wakes it to work of its own. */
const WAKE: WakeupTranscriptStep = {
  kind: "wakeup_message",
  sender: "agy-sess-1/task-7",
  taskId: "agy-sess-1/task-7",
  status: "completed",
  summary: "Command exited with code 0.",
};

interface Scene {
  readonly agy: FakeAgy;
  readonly harness: SessionHarness;
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
  /** Ends the prompt `agy` is answering. */
  readonly answer: PromiseWithResolvers<AcpAnswer>;
}

async function startSession(): Promise<Scene> {
  const answer = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy(async (method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return await answer.promise;
    }
    return { kind: "result", result: {} };
  });
  const wakeup = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  return { agy, harness, wakeup, stdin, running, answer };
}

function toldToDesktop(harness: SessionHarness): string | undefined {
  const frames = harness.emitted.filter(
    (line: JsonRecord) => line.type === "system" && line.subtype === "session_state_changed",
  );
  return stringField(frames.at(-1), "state");
}

function recordSaysBusy(harness: SessionHarness): boolean | undefined {
  return harness.records.at(-1)?.isBusy;
}

/** Every status the record was given from the first time it said busy: none is idle while the work goes on. */
function statusesSinceWorkBegan(harness: SessionHarness): readonly boolean[] {
  const all = harness.records.map((record) => record.isBusy);
  return all.slice(Math.max(0, all.indexOf(true)));
}

/** `agy` starts work nobody asked for just now, as it does when a background task of its own reports back. */
async function agyStartsWorkOfItsOwn(scene: Scene): Promise<void> {
  scene.wakeup.emit(WAKE);
  scene.agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "The build finished; reading its output." },
    }),
  );
  await waitUntil(() => toldToDesktop(scene.harness) === "running");
  await waitUntil(() => recordSaysBusy(scene.harness) === true);
}

async function promptReachesAgy(scene: Scene): Promise<void> {
  await waitUntil(() => scene.agy.calls.some((call) => call.method === "session/prompt"));
  await waitUntil(() => toldToDesktop(scene.harness) === "running");
  // Every record write the turn's start asked for has landed.
  await Bun.sleep(0);
}

async function endSession(scene: Scene): Promise<void> {
  scene.answer.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => toldToDesktop(scene.harness) === "idle");
  scene.stdin.end();
  await scene.running;
}

test("a message that arrives while agy works on its own leaves the session record busy while agy answers it", async () => {
  const scene = await startSession();
  await agyStartsWorkOfItsOwn(scene);

  scene.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "How did it go?" } });
  await promptReachesAgy(scene);
  expect(toldToDesktop(scene.harness)).toBe("running");
  expect(statusesSinceWorkBegan(scene.harness)).not.toContain(false);

  await endSession(scene);
  expect(recordSaysBusy(scene.harness)).toBe(false);
});

test("a message to a resting session marks the record busy for the turn and idle after it", async () => {
  const scene = await startSession();
  expect(recordSaysBusy(scene.harness)).toBe(false);

  scene.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run the suite" } });
  await promptReachesAgy(scene);
  expect(statusesSinceWorkBegan(scene.harness)).toEqual([true]);

  await endSession(scene);
  expect(recordSaysBusy(scene.harness)).toBe(false);
});

test("a prompt answered by an agy started again after the first died keeps the session record busy", async () => {
  const answer = Promise.withResolvers<AcpAnswer>();
  const died = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return { kind: "ended" };
    }
    return { kind: "result", result: {} };
  });
  const startedAgain = createFakeAgy(async (method) => {
    if (method === "session/resume" || method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return await answer.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy: died });
  const spawned = [died, startedAgain];
  const startAgy = (): Promise<{ readonly connection: FakeAgy["connection"]; readonly reason: string }> =>
    Promise.resolve({ connection: (spawned.shift() ?? startedAgain).connection, reason: "" });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, startAgy }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Hello" } });
  await waitUntil(() => startedAgain.calls.some((call) => call.method === "session/prompt"));
  await Bun.sleep(0);
  expect(toldToDesktop(harness)).toBe("running");
  expect(statusesSinceWorkBegan(harness)).not.toContain(false);

  answer.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => toldToDesktop(harness) === "idle");
  stdin.end();
  await running;
  expect(recordSaysBusy(harness)).toBe(false);
});

test("work agy starts on its own while a turn that ended at its reply is still closing keeps Desktop told working", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => firstPrompt.promise);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  // The turn's last look at agy's transcript takes time, as a real read does.
  const finishLook = world.wakeup.holdLooks();
  backgroundTheSuite(world);
  await Bun.sleep(SETTLE_MS);
  agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "The suite reported; reading it." },
    }),
  );
  finishLook();
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "result"));
  // ACP alone opens no turn: the suite's report, read from the transcript once the turn closed, says agy is at work.
  world.wakeup.emit(WAKE);
  await Bun.sleep(SETTLE_MS);
  expect(toldToDesktop(world.harness)).toBe("running");
  expect(recordSaysBusy(world.harness)).toBe(true);

  // agy's own turn ends at its reply, and only then does the session rest.
  const reply = "The mac suite passed.";
  agy.emit(updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } }));
  world.wakeup.emit({ kind: "planner", thinking: "", content: reply, toolCalls: [], usage: undefined });
  await waitUntil(() => toldToDesktop(world.harness) === "idle");
  await waitUntil(() => recordSaysBusy(world.harness) === false);

  firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  world.stdin.end();
  await world.running;
});
