import { expect, test } from "bun:test";
import { adoptingDeps, loseAgy } from "./_acp-adopt-helpers.ts";
import { controlLine } from "./_acp-fake.ts";
import { type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { userLine } from "./_acp-hooks-scene.ts";
import {
  failingAgy,
  LOST,
  MODEL_ARG,
  type ReopenScene,
  resultsOf,
  scriptedAgy,
  startReopenScene,
  stopped,
  TURN_END,
} from "./_acp-stop-reopen-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, AcpSessionMapping, JsonRecord } from "./acp.types.ts";
import { arrayField } from "./acp-json.policy.ts";

/*
 * A peer message the bridge gave `agy` and never showed, owed to the conversation `agy` takes back after a crash, when
 * the `agy` handed it is lost and the turn is stopped while another opens to be given it again: the message is handed
 * over once more, with the next prompt or on a later resume, and never counted as read by an `agy` that never had it.
 * What another model said since `agy`'s last turn, handed over with it, goes to the `agy` opened next too, and once,
 * whether or not the session map moved on at the open before.
 */

const PEER_WORDS = "the cache is stale";
const WARM_ID = "agy-warm-99";
const RESUME_ARGV: readonly string[] = ["--resume=claude-sess-7", MODEL_ARG];
const INITIALIZE = controlLine("init-1", { subtype: "initialize" });
const WARM_ROSTER: JsonRecord = { ...ROSTER_RESULT, sessionId: WARM_ID };

const INTERRUPTED = [
  JSON.stringify({ type: "user", uuid: "prior-u1", message: { role: "user", content: "We are debugging." } }),
  JSON.stringify({
    type: "queue-operation",
    operation: "enqueue",
    commandUuid: "p-1",
    content: PEER_WORDS,
    origin: { kind: "peer", from: "builder" },
  }),
  JSON.stringify({ type: "queue-operation", operation: "dequeue", commandUuid: "p-1" }),
  JSON.stringify({
    type: "assistant",
    uuid: "prior-a1",
    message: { role: "assistant", content: [{ type: "text", text: "Checking the build." }] },
  }),
].join("\n");

const SAID_TO_ANOTHER_MODEL = "We moved to the parser.";
const SWITCHED = [
  INTERRUPTED,
  JSON.stringify({
    type: "user",
    uuid: "other-u1",
    message: { role: "user", content: SAID_TO_ANOTHER_MODEL },
  }),
].join("\n");

/** A session gone back to `agy` after another model spoke, on the edges the harness gives it but for `edgesOf`'s. */
function switchedScene(
  starts: Parameters<typeof startReopenScene>[0],
  edgesOf?: (deps: AcpSessionDeps) => Partial<AcpSessionDeps>,
): ReopenScene {
  return startReopenScene(starts, {
    first: INITIALIZE,
    argv: RESUME_ARGV,
    existingTranscript: SWITCHED,
    initialMappings: new Map<string, AcpSessionMapping>([
      ["claude-sess-7", { agySessionId: WARM_ID, lastSyncedUuid: "prior-a1", hasPinnedServers: false }],
    ]),
    ...(edgesOf !== undefined && { edgesOf }),
  });
}

/** What `agy` was told with each prompt beside the person's message. */
function contextsOf(agy: FakeAgy): readonly string[] {
  return agy.calls
    .filter((call) => call.method === "prompt")
    .map((call) => arrayField(call.params, "context").join("\n"));
}

function timesHandedOver(agys: readonly FakeAgy[]): number {
  return agys.flatMap(contextsOf).join("\n").split(PEER_WORDS).length - 1;
}

test.each([
  ["with the next prompt", true],
  ["on a later resume", false],
] as const)(
  "a stopped reopen leaves the owed peer message to be handed over once, %s",
  async (_how, hasNextPrompt) => {
    const opens = Promise.withResolvers<void>();
    const lost = scriptedAgy(() => LOST, { opened: WARM_ROSTER });
    lost.modelCalls.isReached = false;
    const reopened = scriptedAgy(() => TURN_END, { opens: opens.promise, opened: WARM_ROSTER });
    const crashed = startReopenScene([lost, reopened], {
      first: INITIALIZE,
      argv: RESUME_ARGV,
      existingTranscript: INTERRUPTED,
      initialMappings: new Map<string, AcpSessionMapping>([
        ["claude-sess-7", { agySessionId: WARM_ID, lastSyncedUuid: "prior-a1", hasPinnedServers: false }],
      ]),
    });
    crashed.stdin.push(userLine("u-2", "Continue please"));
    await crashed.reopening;
    await crashed.pressStop();
    opens.resolve();
    await waitUntil(() => resultsOf(crashed.harness.emitted).length > 0, "the stopped turn's result");
    if (hasNextPrompt) {
      crashed.stdin.push(userLine("u-3", "And the tests?"));
      await waitUntil(() => resultsOf(crashed.harness.emitted).length > 1, "the next message's result");
    }
    crashed.stdin.end();
    await crashed.running;
    const later = scriptedAgy(() => TURN_END, { opened: WARM_ROSTER });
    const resumed = startReopenScene([later], {
      first: INITIALIZE,
      argv: RESUME_ARGV,
      existingTranscript: [INTERRUPTED, ...crashed.harness.transcriptLines].join("\n"),
      initialMappings: crashed.harness.sessionMappings,
    });
    resumed.stdin.push(userLine("u-4", "Where were we?"));
    await waitUntil(() => resultsOf(resumed.harness.emitted).length > 0, "the resumed session's result");
    resumed.stdin.end();
    await resumed.running;
    expect(resultsOf(crashed.harness.emitted)[0]).toEqual(stopped("u-2"));
    expect(contextsOf(lost)).toEqual([expect.stringContaining(PEER_WORDS)]);
    expect(timesHandedOver([reopened, later])).toBe(1);
  },
);

test.each([
  ["opened in its place", true],
  ["opened for the next message, when none opens in its place", false],
] as const)(
  "an agy lost on its first prompt leaves the whole of its handoff, once, to the agy %s",
  async (_which, isReopened) => {
    const lost = scriptedAgy(() => LOST, { opened: WARM_ROSTER });
    lost.modelCalls.isReached = false;
    const next = scriptedAgy(() => TURN_END, { opened: WARM_ROSTER });
    const starts = {
      true: [lost, next] as const,
      false: [lost, failingAgy(Promise.resolve()), next] as const,
    };
    const scene = switchedScene(starts[`${isReopened}`]);
    scene.stdin.push(userLine("u-2", "Continue please"));
    await waitUntil(() => resultsOf(scene.harness.emitted).length > 0, "the first message's result");
    if (!isReopened) {
      scene.stdin.push(userLine("u-3", "And the tests?"));
      await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "the next message's result");
    }
    scene.stdin.end();
    await scene.running;
    const [told] = contextsOf(next);
    expect(told?.split(SAID_TO_ANOTHER_MODEL)).toHaveLength(2);
    expect(told?.split(PEER_WORDS)).toHaveLength(2);
    expect(told).not.toContain("We are debugging.");
  },
);

const DELTA_INTRO = "The user spoke with another model";

const EACH_ONCE = [1, 1, 1];

/** How often `agy` was told that another model spoke, what was said to it, and the peer message. */
function timesTold(agy: FakeAgy): readonly number[] {
  const told = contextsOf(agy).join("\n");
  return [DELTA_INTRO, SAID_TO_ANOTHER_MODEL, PEER_WORDS].map((words) => told.split(words).length - 1);
}

test("an agy that dies as its open is adopted leaves its handoff, once, to the next agy", async () => {
  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const dying = scriptedAgy(() => LOST, { opened: WARM_ROSTER });
  const next = scriptedAgy(() => TURN_END, { opened: WARM_ROSTER });
  const scene = switchedScene([dying, next], (deps) =>
    adoptingDeps(deps, { held: held.promise, isTaken: true, onReached: reached.resolve }),
  );
  scene.stdin.push(userLine("u-2", "Continue please"));
  await reached.promise;
  await loseAgy(scene.harness, dying);
  held.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 0, "the first message's result");
  scene.stdin.push(userLine("u-3", "And the tests?"));
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "the next message's result");
  scene.stdin.end();
  await scene.running;
  expect(contextsOf(dying)).toEqual([]);
  expect(timesTold(next)).toEqual(EACH_ONCE);
});

test("an agy lost on its first prompt leaves its handoff, once, though the session map could not be written", async () => {
  const lost = scriptedAgy(() => LOST, { opened: WARM_ROSTER });
  lost.modelCalls.isReached = false;
  const next = scriptedAgy(() => TURN_END, { opened: WARM_ROSTER });
  const scene: ReopenScene = switchedScene([lost, next], ({ sessionMap }) => {
    if (sessionMap === undefined) {
      throw new Error("the harness gives the session a map");
    }
    return {
      sessionMap: {
        ...sessionMap,
        write: (sessionId: string, mapping: AcpSessionMapping): Promise<void> => {
          if (scene.hasStartedAgain()) {
            return sessionMap.write(sessionId, mapping);
          }
          return Promise.reject(new Error("disk full"));
        },
      },
    };
  });
  scene.stdin.push(userLine("u-2", "Continue please"));
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 0, "the message's result");
  scene.stdin.end();
  await scene.running;
  expect(timesTold(next)).toEqual(EACH_ONCE);
});
