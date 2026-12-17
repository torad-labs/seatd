import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { linesRead, waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Where a turn of `agy`'s own begins and ends depends on whether a step of the session's transcript was ever read.
 * Until one is, ACP opens the turn and its quiet ends it, a turn of thoughts alone included, and Desktop is told once,
 * when a person's turn ends, that this is how `agy`'s own work is shown. Once one is, what `agy` says with no turn open
 * waits for the transcript: a person's next turn draws it first, inside that turn, and a Stop leaves it waiting.
 */

const QUIET_MS = 20;
const UNREAD = "transcript has not been read";
/** A bracketed text drawn as a delta, which is how every text in these scenes is written. */
const DRAWN_TEXT = /"(?:text|thinking)":"(?<text>\[[^\]]*\])"/u;

interface Scene {
  readonly harness: SessionHarness;
  readonly agy: ReturnType<typeof createFakeAgy>;
  readonly transcript: ReturnType<typeof createFakeWakeupWatch>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
}

async function startScene(): Promise<Scene> {
  const agy = createFakeAgy((method: string) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const transcript = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    unsolicitedIdleMs: QUIET_MS,
    wakeupWatch: transcript.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, replySettleMs: QUIET_MS }, stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);
  return { harness, agy, transcript, stdin, running };
}

function said(kind: "agent_message_chunk" | "agent_thought_chunk", text: string): JsonRecord {
  return updateEnvelope({ sessionUpdate: kind, content: { type: "text", text } });
}

function results(scene: Scene): readonly JsonRecord[] {
  return scene.harness.emitted.filter((line) => line.type === "result");
}

/** What Desktop was shown, in order: states, results by their message, drawn texts and notices. */
function shown(scene: Scene): readonly string[] {
  return scene.harness.emitted.flatMap((line): string[] => {
    if (line.type === "result") {
      return [`result ${String(line.user_message_uuid)}`];
    }
    if (line.subtype === "session_state_changed") {
      return [`state ${stringField(line, "state") ?? ""}`];
    }
    if (line.subtype === "informational") {
      return [`notice ${String(line.content).includes(UNREAD)}`];
    }
    const text = DRAWN_TEXT.exec(JSON.stringify(line))?.groups?.text;
    if (text === undefined || line.type !== "stream_event") {
      return [];
    }
    return [`drawn ${text}`];
  });
}

async function personsTurn(scene: Scene, uuid: string): Promise<void> {
  const before = results(scene).length;
  scene.stdin.push({ type: "user", uuid, message: { role: "user", content: "Go on" } });
  await waitUntil(() => results(scene).length > before && scene.harness.records.at(-1)?.isBusy === false);
}

test("with no transcript step read, a turn of agy's own thoughts opens over ACP and ends at its quiet, and Desktop is told once why", async () => {
  const scene = await startScene();
  await personsTurn(scene, "u-1");
  scene.agy.emit(said("agent_thought_chunk", "[thinking alone]"));
  await waitUntil(() => results(scene).length === 2);
  await personsTurn(scene, "u-2");
  scene.stdin.end();
  await scene.running;

  expect(shown(scene)).toEqual([
    "state running",
    "result u-1",
    "state idle",
    "notice true",
    "state running",
    "drawn [thinking alone]",
    "result null",
    "state idle",
    "state running",
    "result u-2",
    "state idle",
  ]);
});

test("once a transcript step was read, what agy says with no turn open is drawn first inside the person's next turn, which has one result; a Stop before it leaves it waiting", async () => {
  const scene = await startScene();
  scene.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Start" } });
  await waitUntil(() => scene.agy.calls.some((call) => call.method === "session/prompt"));
  scene.transcript.emit({ kind: "user_input", content: "<USER_REQUEST>\nStart\n</USER_REQUEST>" });
  await waitUntil(() => results(scene).length === 1 && scene.harness.records.at(-1)?.isBusy === false);
  scene.agy.emit(said("agent_message_chunk", "[said on its own]"));
  await linesRead();
  scene.stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(scene.harness.emitted, "stop") !== undefined);
  await personsTurn(scene, "u-2");
  scene.stdin.end();
  await scene.running;

  // The step was read after the first turn ended, so Desktop was told once, then, how agy's own work showed.
  expect(shown(scene)).toEqual([
    "state running",
    "result u-1",
    "state idle",
    "notice true",
    "state running",
    "drawn [said on its own]",
    "result u-2",
    "state idle",
  ]);
});
