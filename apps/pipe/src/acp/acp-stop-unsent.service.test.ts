import { expect, test } from "bun:test";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { commandHook, INITIALIZE, settingsOf, startHooksScene, userLine } from "./_acp-hooks-scene.ts";
import { failingAgy } from "./_acp-stop-reopen-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type {
  AcpSessionDeps,
  AcpSessionMapping,
  AgentAnswer,
  JsonRecord,
  SessionRecordStore,
} from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Stop for a message `agy` has not been given (#119), on the real translator with only its edges faked, wherever the
 * message waits: the busy-record write with `agy` open and idle, the end of the turn before it once Desktop has that
 * turn's result, a `UserPromptSubmit` hook, an open of `agy` that fails after the Stop, and the resume of `agy`. The
 * message is never given to `agy` and has one result saying it was stopped, as a stopped turn says it (stop reason
 * `cancelled`); a message sent after the Stop runs.
 */

const MODEL_ARG = "--model=claude-antigravity--gem-4-neon";
const STOP = controlLine("stop-1", { subtype: "interrupt" });
const TURN_END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };

interface Outcome {
  readonly uuid: string | undefined;
  readonly isError: unknown;
  readonly stopReason: string | undefined;
}

function resultsOf(emitted: readonly JsonRecord[]): readonly Outcome[] {
  return emitted
    .filter((line) => line.type === "result")
    .map((line) => ({
      uuid: stringField(line, "user_message_uuid"),
      isError: line.is_error,
      stopReason: stringField(line, "stop_reason"),
    }));
}

function stopped(uuid: string): Outcome {
  return { uuid, isError: true, stopReason: "cancelled" };
}

/** The words of each prompt `agy` was given. */
function promptsOf(agy: FakeAgy): readonly string[] {
  return agy.calls
    .filter((call) => call.method === "prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

/**
 * An `agy` that opens, once `opens` lets it, by the method it was asked with, and ends every prompt, the first only
 * once `firstEnds` lets it.
 */
function openingAgy(
  opens: Promise<void>,
  options: { readonly methods?: string[]; readonly firstEnds?: Promise<void> } = {},
): FakeAgy {
  let prompts = 0;
  return createFakeAgy(async (method) => {
    if (method === "open" || method === "reopen") {
      options.methods?.push(method);
      await opens;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      prompts += 1;
      if (prompts === 1) {
        await options.firstEnds;
      }
      return TURN_END;
    }
    return { kind: "result", result: {} };
  });
}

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

test("a Stop while the busy record of a message is written, agy open and idle, stops the message before agy has it", async () => {
  const agy = openingAgy(Promise.resolve());
  const harness = createSessionHarness({ argv: [MODEL_ARG], agy });
  const record = heldRecordOf(harness);
  const stdin = createLineStream();
  const running = runAcpSession(record.deps, stdin.iterable);
  stdin.push(INITIALIZE);
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "agy opened");
  record.arm(true);
  stdin.push(userLine("u-1", "first task"));
  await record.reached;
  await pressStop(stdin, harness);
  record.release();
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

test("a Stop after a turn's result, while its end is still kept, stops the message queued behind it and not the turn", async () => {
  const firstEnds = Promise.withResolvers<void>();
  const agy = openingAgy(Promise.resolve(), { firstEnds: firstEnds.promise });
  const harness = createSessionHarness({ argv: [MODEL_ARG], agy });
  const record = heldRecordOf(harness);
  const stdin = createLineStream();
  const running = runAcpSession(record.deps, stdin.iterable);
  stdin.push(INITIALIZE);
  stdin.push(userLine("u-1", "first task"));
  await waitUntil(() => promptsOf(agy).length > 0, "agy working on the first message");
  stdin.push(userLine("u-2", "next task", { priority: "later" }));
  record.arm(false);
  firstEnds.resolve();
  await record.reached;
  await pressStop(stdin, harness);
  record.release();
  await waitUntil(() => resultsOf(harness.emitted).length > 1, "both results");
  stdin.end();
  await running;
  expect(promptsOf(agy)).toEqual([expect.stringContaining("first task")]);
  expect(resultsOf(harness.emitted)).toEqual([
    { uuid: "u-1", isError: false, stopReason: "end_turn" },
    stopped("u-2"),
  ]);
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
  const agy = openingAgy(Promise.resolve());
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
  const methods: string[] = [];
  const agy = openingAgy(resumed.promise, { methods });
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
  await waitUntil(() => methods.length > 0, "agy asked to resume");
  stdin.push(userLine("u-1", "first task"));
  await pressStop(stdin, harness);
  resumed.resolve();
  await waitUntil(() => resultsOf(harness.emitted).length > 0, "the stopped message's result");
  stdin.end();
  await running;
  expect(methods).toEqual(["reopen"]);
  expect(promptsOf(agy)).toEqual([]);
  expect(resultsOf(harness.emitted)).toEqual([stopped("u-1")]);
});
