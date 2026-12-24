import { expect, test } from "bun:test";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type SessionHarness,
} from "./_acp-fake.ts";
import { commandHook, INITIALIZE, settingsOf, startHooksScene, userLine } from "./_acp-hooks-scene.ts";
import {
  done,
  failingAgy,
  MODEL_ARG,
  promptsOf,
  resultsOf,
  scriptedAgy,
  stopped,
  TURN_END,
} from "./_acp-stop-reopen-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type {
  AcpSessionDeps,
  AcpSessionMapping,
  AgentAnswer,
  JsonRecord,
  SessionRecordStore,
} from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Stop for a message `agy` has not been given (#119), on the real translator with only its edges faked, wherever the
 * message waits: the busy-record write with `agy` open and idle, the end of the turn before it once Desktop has that
 * turn's result, a `UserPromptSubmit` hook, an open of `agy` that fails after the Stop, and the resume of `agy`. The
 * message is never given to `agy` and has one result saying it was stopped, as a stopped turn says it (stop reason
 * `cancelled`); a message sent after the Stop runs.
 */

const STOP = controlLine("stop-1", { subtype: "interrupt" });

/** The session's busy record, whose next write saying `isBusy` is held from when `arm` is called until `release`. */
interface HeldRecord {
  readonly deps: AcpSessionDeps;
  arm(isBusy: boolean): void;
  /** Settles once the armed write is held. */
  readonly reached: Promise<void>;
  release(): void;
}

function heldRecordOf(harness: SessionHarness): HeldRecord {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const armed = new Set<boolean>();
  return {
    deps: {
      ...harness.deps,
      openSessionRecord: (sessionId: string): SessionRecordStore => {
        const store = harness.deps.openSessionRecord(sessionId);
        return {
          ...store,
          write: async (input: Parameters<SessionRecordStore["write"]>[0]): Promise<void> => {
            if (armed.delete(input.isBusy)) {
              reached.resolve();
              await released.promise;
            }
            await store.write(input);
          },
        };
      },
    },
    arm: (isBusy: boolean): void => {
      armed.add(isBusy);
    },
    reached: reached.promise,
    release: released.resolve,
  };
}

/** Desktop's Stop, read and answered. */
async function pressStop(stdin: { push(line: JsonRecord): void }, harness: SessionHarness): Promise<void> {
  stdin.push(STOP);
  await waitUntil(() => findControlReply(harness.emitted, "stop-1") !== undefined, "the Stop answered");
}

test("Stop during a busy-record write reaches only the message not yet given, on either edge of the turn", async () => {
  for (const [edge, prompt, expected] of [
    ["opening", "second task", [stopped("u-1"), done("u-2")]],
    ["closing", "first task", [done("u-1"), stopped("u-2")]],
  ] as const) {
    const firstEnds = Promise.withResolvers<AgentAnswer>();
    const agy = scriptedAgy(() => firstEnds.promise);
    const harness = createSessionHarness({ argv: [MODEL_ARG], agy });
    const record = heldRecordOf(harness);
    const stdin = createLineStream();
    const running = runAcpSession(record.deps, stdin.iterable);
    stdin.push(INITIALIZE);
    if (edge === "opening") {
      await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "agy opened");
      record.arm(true);
    }
    stdin.push(userLine("u-1", "first task"));
    if (edge === "closing") {
      await waitUntil(() => promptsOf(agy).length > 0, "agy working on the first message");
      stdin.push(userLine("u-2", "next task", { priority: "later" }));
      record.arm(false);
    }
    firstEnds.resolve(TURN_END);
    await record.reached;
    await pressStop(stdin, harness);
    record.release();
    if (edge === "opening") {
      await waitUntil(() => resultsOf(harness.emitted).length > 0, "the stopped message's result");
      stdin.push(userLine("u-2", "second task"));
    }
    await waitUntil(() => resultsOf(harness.emitted).length > 1, "both results");
    stdin.end();
    await running;
    expect(promptsOf(agy), edge).toEqual([expect.stringContaining(prompt)]);
    expect(resultsOf(harness.emitted), edge).toEqual(expected);
  }
});

test("a Stop while a message waits for its UserPromptSubmit hook, agy open and idle, stops it before agy has it", async () => {
  const hook = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: settingsOf([["UserPromptSubmit", [commandHook("gate")]]]),
    answers: { gate: { until: hook.promise } },
  });
  scene.stdin.push(INITIALIZE);
  await waitUntil(() => findControlReply(scene.harness.emitted, "init-1") !== undefined, "agy opened");
  scene.stdin.push(userLine("u-1", "first task"));
  await waitUntil(() => scene.runs.length > 0, "the hook running");
  await pressStop(scene.stdin, scene.harness);
  hook.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 0, "the stopped message's result");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(scene.agy)).toEqual([]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1")]);
});

test("an open of agy that fails after the Stop answers the message as stopped, and the next message opens agy and runs", async () => {
  const agy = scriptedAgy(() => TURN_END);
  const harness = createSessionHarness({ argv: [MODEL_ARG], agy });
  const starting = Promise.withResolvers<void>();
  const failing = Promise.withResolvers<void>();
  let starts = 0;
  const deps: AcpSessionDeps = {
    ...harness.deps,
    startAgy: (...args) => {
      starts += 1;
      if (starts === 1) {
        starting.resolve();
        return { connection: failingAgy(failing.promise).connection, reason: "" };
      }
      return harness.deps.startAgy(...args);
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(userLine("u-1", "first task"));
  await starting.promise;
  await pressStop(stdin, harness);
  failing.resolve();
  await waitUntil(() => resultsOf(harness.emitted).length > 0, "the stopped message's result");
  stdin.push(userLine("u-2", "second task"));
  await waitUntil(() => resultsOf(harness.emitted).length > 1, "the next message's result");
  stdin.end();
  await running;
  expect(promptsOf(agy)).toEqual([expect.stringContaining("second task")]);
  expect(resultsOf(harness.emitted)).toEqual([
    stopped("u-1"),
    { uuid: "u-2", isError: false, stopReason: "end_turn" },
  ]);
});

test("a message sent while agy resumes its conversation, stopped before agy resumed, is never given to agy", async () => {
  const resumed = Promise.withResolvers<void>();
  const agy = scriptedAgy(() => TURN_END, { opens: resumed.promise });
  const methods = (): string[] =>
    agy.calls.map(({ method }) => method).filter((method) => method === "open" || method === "reopen");
  const transcript = [
    JSON.stringify({ type: "user", uuid: "u-old", message: { role: "user", content: "Old turn" } }),
    JSON.stringify({
      type: "assistant",
      uuid: "a-old",
      message: { role: "assistant", content: [{ type: "text", text: "Old answer" }] },
    }),
  ].join("\n");
  const harness = createSessionHarness({
    argv: ["--resume=claude-sess-7", MODEL_ARG],
    agy,
    existingTranscript: `${transcript}\n`,
    initialMappings: new Map<string, AcpSessionMapping>([
      ["claude-sess-7", { agySessionId: "agy-warm-99", lastSyncedUuid: "a-old", hasPinnedServers: false }],
    ]),
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(INITIALIZE);
  await waitUntil(() => methods().length > 0, "agy asked to resume");
  stdin.push(userLine("u-1", "first task"));
  await pressStop(stdin, harness);
  resumed.resolve();
  await waitUntil(() => resultsOf(harness.emitted).length > 0, "the stopped message's result");
  stdin.end();
  await running;
  expect(methods()).toEqual(["reopen"]);
  expect(promptsOf(agy)).toEqual([]);
  expect(resultsOf(harness.emitted)).toEqual([stopped("u-1")]);
});
