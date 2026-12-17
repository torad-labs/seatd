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
} from "./_acp-fake.ts";
import { userLine } from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A Stop while the `agy` that held a turn's prompt was lost and another is opened to be given it again
 * (`reviveAndResendPrompt`), on the real translator with only its edges faked: the turn ends with one result saying
 * it was stopped, the new `agy` is never given the prompt and stays open for the next message, and a message waiting
 * behind the turn runs after it. A Stop once the new `agy` has the prompt is an ordinary turn's: `agy` is told to
 * cancel it.
 */

type StartAgy = AcpSessionDeps["startAgy"];

const MODEL_ARG = "--model=claude-antigravity--gem-4-neon";
const STOP = controlLine("stop-1", { subtype: "interrupt" });
const TURN_END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const LOST: AcpAnswer = { kind: "ended" };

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

function promptsOf(agy: FakeAgy): readonly string[] {
  return agy.calls
    .filter((call) => call.method === "session/prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

function methodsOf(agy: FakeAgy): readonly string[] {
  return agy.calls.map((call) => call.method);
}

/** An `agy` lost holding the first prompt it is given: its connection ends before it answers. */
function lostAgy(): FakeAgy {
  return createFakeAgy((method) => {
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return LOST;
    }
    return { kind: "result", result: {} };
  });
}

/** The `agy` opened in place of the lost one: it opens once `opens` lets it, and answers each prompt with `answer`. */
function nextAgy(opens: Promise<void>, answer: () => Promise<AcpAnswer> | AcpAnswer): FakeAgy {
  return createFakeAgy(async (method) => {
    if (method === "session/new" || method === "session/resume") {
      await opens;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return await answer();
    }
    return { kind: "result", result: {} };
  });
}

interface Reopening {
  readonly harness: SessionHarness;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
  /** Settles once the second `agy` was asked to open. */
  readonly reopening: Promise<void>;
}

/** A session whose first `agy` is `first` and whose every later one is `next`, `u-1` sent. */
function startReopening(first: FakeAgy, next: FakeAgy): Reopening {
  const harness = createSessionHarness({ argv: [MODEL_ARG], agy: first });
  const reopening = Promise.withResolvers<void>();
  let starts = 0;
  const deps: AcpSessionDeps = {
    ...harness.deps,
    startAgy: async (...args: Parameters<StartAgy>): ReturnType<StartAgy> => {
      starts += 1;
      if (starts === 1) {
        return await harness.deps.startAgy(...args);
      }
      reopening.resolve();
      return { connection: next.connection, reason: "" };
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(userLine("u-1", "first task"));
  return { harness, stdin, running, reopening: reopening.promise };
}

async function pressStop(scene: Reopening): Promise<void> {
  scene.stdin.push(STOP);
  await waitUntil(() => findControlReply(scene.harness.emitted, "stop-1") !== undefined, "the Stop answered");
}

test("a Stop while agy is reopened to be given a lost prompt again ends the turn as stopped; the next message runs", async () => {
  const first = lostAgy();
  const opens = Promise.withResolvers<void>();
  const next = nextAgy(opens.promise, () => TURN_END);
  const scene = startReopening(first, next);
  await scene.reopening;
  scene.stdin.push(userLine("u-2", "second task"));
  await pressStop(scene);
  opens.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "both messages' results");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(first)).toEqual([expect.stringContaining("first task")]);
  expect(promptsOf(next)).toEqual([expect.stringContaining("second task")]);
  expect(resultsOf(scene.harness.emitted)).toEqual([
    { uuid: "u-1", isError: false, stopReason: "cancelled" },
    { uuid: "u-2", isError: false, stopReason: "end_turn" },
  ]);
});

test("a Stop once the reopened agy has the prompt again is that turn's: agy is told to cancel it, and it ends stopped", async () => {
  const first = lostAgy();
  const given = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const next = nextAgy(Promise.resolve(), async () => {
    given.resolve();
    await cancelled.promise;
    return CANCELLED;
  });
  const scene = startReopening(first, next);
  await given.promise;
  await pressStop(scene);
  await waitUntil(() => methodsOf(next).includes("session/cancel"), "agy told to cancel the prompt");
  cancelled.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 0, "the turn's result");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(next)).toEqual([expect.stringContaining("first task")]);
  expect(resultsOf(scene.harness.emitted)).toEqual([
    { uuid: "u-1", isError: false, stopReason: "cancelled" },
  ]);
});
