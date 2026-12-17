import { expect, test } from "bun:test";
import {
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  ROSTER_RESULT,
  updateEnvelope,
} from "../acp/_acp-fake.ts";
import { createFakeWakeupWatch } from "../acp/_acp-fake-stores.ts";
import { linesRead } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { runAcpSession } from "../acp/acp-session.service.ts";
import {
  CLEAR_UUID,
  GEMINI,
  INITIALIZE,
  launchArgsOn,
  OLD_ID,
  onSession,
  typed,
} from "./_pipe-clear-scene.ts";
import { control, feedThrough, type Scene } from "./_pipe-drain-scene.ts";
import { childInput } from "./_pipe-live-codex.ts";
import { until } from "./_pipe-scene.ts";

const BARRIER = '{"type":"system","subtype":"output-barrier"}';
const AFTER_MESSAGES = control("after-M", "get_binary_version");
/** How long `agy` stays quiet before its own turn's reply is taken as the end of it. */
const SETTLE_MS = 10;

interface OutputBarrier {
  waiting: Promise<void>;
  release(): void;
  beforeOutput(bytes: Uint8Array): Promise<void> | undefined;
}

interface Gemini {
  feed(): void;
  readonly calls: readonly string[];
  readonly real: readonly string[];
  readonly emitted: readonly JsonRecord[];
  allowA(): void;
  stop(): void;
  wake(): Promise<void>;
  finish(): Promise<void>;
}

function backpressuredOutput(): OutputBarrier {
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    waiting: waiting.promise,
    release: release.resolve,
    beforeOutput(bytes: Uint8Array): Promise<void> | undefined {
      if (new TextDecoder().decode(bytes).includes("output-barrier")) {
        waiting.resolve();
        return release.promise;
      }
      return undefined;
    },
  };
}

function backendFor(
  calls: string[],
  allowA: Promise<void>,
  allowM: Promise<void>,
): ReturnType<typeof createFakeAgy> {
  return createFakeAgy(async (method, params) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      const text = JSON.stringify(params.prompt);
      calls.push(text);
      if (text.includes("human-A")) {
        await allowA;
      } else {
        await allowM;
      }
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

/** `agy` goes on by itself: it says a reply over ACP, and its transcript then records it, which ends that turn. */
async function replyOnItsOwn(
  edge: ReturnType<typeof createFakeAgy>,
  transcript: ReturnType<typeof createFakeWakeupWatch>,
): Promise<void> {
  const text = "scheduled update";
  edge.emit(updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
  await linesRead();
  transcript.emit({ kind: "planner", thinking: "", content: text, toolCalls: [], usage: undefined });
}

function relayOutput(scene: Scene, emitted: JsonRecord[], real: string[], frame: JsonRecord): void {
  emitted.push(frame);
  const line = JSON.stringify(frame);
  if (frame.type === "result") {
    real.push(line);
  }
  scene.first?.say(line);
}

function geminiOn(scene: Scene): Gemini {
  const stdin = createLineStream();
  const shutdown = Promise.withResolvers<void>();
  const allowA = Promise.withResolvers<void>();
  const allowM = Promise.withResolvers<void>();
  const calls: string[] = [];
  const real: string[] = [];
  const edge = backendFor(calls, allowA.promise, allowM.promise);
  const transcript = createFakeWakeupWatch();
  const h = createSessionHarness({
    argv: [`--session-id=${OLD_ID}`, `--model=${GEMINI}`],
    agy: edge,
    unsolicitedIdleMs: SETTLE_MS,
    wakeupWatch: transcript.port,
  });
  let closed = false;
  const session = runAcpSession(
    {
      ...h.deps,
      replySettleMs: SETTLE_MS,
      writeLine: (frame: JsonRecord): void => {
        if (!closed) {
          relayOutput(scene, h.emitted, real, frame);
        }
      },
    },
    stdin.iterable,
    { shutdown: shutdown.promise },
  );
  const stop = (): void => {
    closed = true;
    shutdown.resolve();
    stdin.end();
  };
  return {
    ...childInput(scene, stdin),
    calls,
    real,
    emitted: h.emitted,
    allowA: allowA.resolve,
    stop,
    wake: (): Promise<void> => replyOnItsOwn(edge, transcript),
    finish: async (): Promise<void> => {
      stop();
      allowA.resolve();
      allowM.resolve();
      await session;
    },
  };
}

async function bufferSelfTurn(scene: Scene, gemini: Gemini, barrier: Promise<void>): Promise<void> {
  await feedThrough(scene, gemini, INITIALIZE);
  await until(() => scene.seen().some((line) => line.includes('"request_id":"init"')), "Gemini ready");
  scene.first?.say(BARRIER);
  await barrier;
  await gemini.wake();
  await until(() => gemini.real.length === 1, "Gemini finished a self-turn while Desktop output was blocked");
}

for (const { name, clear, finishA, owed, owners } of [
  { name: "A and M pending", clear: false, finishA: false, owed: ["A", "M"], owners: [null] },
  {
    name: "A, M and clear pending",
    clear: true,
    finishA: false,
    owed: ["A", "M", CLEAR_UUID],
    owners: [null],
  },
  { name: "A answered before exit", clear: false, finishA: true, owed: ["M"], owners: [null, "A"] },
]) {
  test(`a buffered autonomous Gemini result cannot answer a later human message: ${name}`, async () => {
    const output = backpressuredOutput();
    await onSession(
      launchArgsOn(GEMINI),
      async (scene) => {
        const gemini = geminiOn(scene);
        try {
          await bufferSelfTurn(scene, gemini, output.waiting);
          expect(gemini.emitted.some((frame) => frame.type === "user")).toBe(false);
          const lines = [typed("human-A", "", "A"), typed("human-M", '"priority":"later",', "M")];
          if (clear) {
            lines.push(typed("/clear"));
          }
          scene.host.send([...lines, AFTER_MESSAGES, ""].join("\n"));
          await feedThrough(scene, gemini, AFTER_MESSAGES);
          await until(
            () =>
              gemini.calls.length === 1 &&
              gemini.emitted.some((frame) => JSON.stringify(frame).includes('"request_id":"after-M"')),
            "A started and M arrived",
          );
          if (finishA) {
            gemini.allowA();
            await until(() => gemini.calls.length === 2, "M started after the real reply for A");
          }
          expect(scene.seen().some((line) => line.includes('"type":"result"'))).toBe(false);
          gemini.stop();
          scene.first?.closeInput();
          scene.first?.end({ code: 1, signal: undefined });
          output.release();
          expect(await scene.running).toBe(1);
          expect(scene.host.started).toHaveLength(1);
          const results = scene.seen().filter((line) => line.includes('"type":"result"'));
          expect(results.slice(0, owners.length)).toEqual([...gemini.real]);
          expect(gemini.real.map((line) => JSON.parse(line).user_message_uuid)).toEqual(owners);
          expect(gemini.real.every((line) => JSON.parse(line).is_error === false)).toBe(true);
          const failures = results.slice(owners.length);
          expect(failures.map((line) => JSON.parse(line).user_message_uuid)).toEqual(owed);
          expect(failures.every((line) => line.includes('"is_error":true'))).toBe(true);
        } finally {
          output.release();
          await gemini.finish();
          scene.first?.end({ code: 1, signal: undefined });
          await scene.running;
        }
      },
      { beforeOutput: output.beforeOutput },
    );
  });
}
