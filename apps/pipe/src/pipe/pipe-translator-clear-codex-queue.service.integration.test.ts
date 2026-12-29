import { expect, test } from "bun:test";
import { createFakeRpc } from "../codex/_codex-fake-rpc.ts";
import { BRIEF, CODEX, inputOf, launchArgsOn, onSession, typed } from "./_pipe-clear-scene.ts";
import { attachCodex } from "./_pipe-live-codex.ts";
import { until } from "./_pipe-scene.ts";
import { INITIALIZE } from "./_pipe-turn-scene.ts";

type Scene = Parameters<Parameters<typeof onSession>[1]>[0];
const SECOND = 2;
const THIRD = 3;
const TASK = "work accepted before the clear";
const AFTER_CLEAR =
  '{"type":"control_request","request_id":"after-clear","request":{"subtype":"get_context_usage"}}';
const AFTER_RESULT =
  '{"type":"control_request","request_id":"after-result","request":{"subtype":"get_context_usage"}}';

function resultsBeforeReset(seen: readonly string[]): readonly string[] {
  const reset = seen.findIndex((line) => line.includes('"type":"conversation_reset"'));
  if (reset === -1) {
    throw new Error("Desktop has not received the reset");
  }
  return seen.slice(0, reset).filter((line) => line.includes('"type":"result"'));
}

/** A control line delimits input ordering without sleeping: it can pass a waiting clear, but not a completed swap. */
async function clearIsWaiting(scene: Scene): Promise<void> {
  scene.host.send(`${typed("/clear")}\n${AFTER_CLEAR}\n`);
  await until(
    () => inputOf(scene.first).includes(AFTER_CLEAR),
    "clear was read and following control passed",
  );
}

async function afterFirstResult(scene: Scene): Promise<boolean> {
  await until(
    () => scene.seen().some((line) => line.includes('"type":"result"')),
    "Desktop received first result",
  );
  scene.host.send(`${AFTER_RESULT}\n`);
  await until(
    () => inputOf(scene.first).includes(AFTER_RESULT) || scene.host.started.length > 1,
    "control or premature replacement",
  );
  return inputOf(scene.first).includes(AFTER_RESULT);
}

/** Hold the old program between the brief's result and its next turn, where a premature clear loses work. */
function backendOn(scene: Scene): {
  readonly codex: ReturnType<typeof attachCodex>;
  readonly started: readonly string[];
  readonly resume: PromiseWithResolvers<void>;
  complete(id: string): void;
} {
  const started: string[] = [];
  const resume = Promise.withResolvers<void>();
  const backend = createFakeRpc((method, params) => {
    if (method === "thread/start" || method === "thread/resume") {
      return { kind: "result", result: { thread: { id: "test-thread" } } };
    }
    if (method === "turn/start") {
      started.push(JSON.stringify(params.input));
      return { kind: "result", result: { turn: { id: `turn-${started.length}` } } };
    }
    return { kind: "result", result: {} };
  });
  const complete = (id: string): void =>
    backend.emit({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { id, status: "completed" } },
    });
  const codex = attachCodex(scene, {
    start: () => Promise.resolve({ connection: backend.connection, reason: "" }),
    idle: () => {
      if (started.length === 1) {
        return resume.promise;
      }
      return Promise.resolve();
    },
  });
  return { codex, started, complete, resume };
}

// The stock pipeTurn payload, including the daemon-verified origin for a peer notice. Neither has a UUID.
for (const { what, extra } of [
  { what: "person's turn", extra: "" },
  {
    what: "peer notice",
    extra:
      ',"origin":{"kind":"peer","msg_id":"notice-1","verifiedPeerPid":1234,"verifiedPeerProcStart":"fixture-start"}',
  },
]) {
  const line = `{"type":"user","message":{"role":"user","content":"${TASK}"},"parent_tool_use_id":null,"priority":"next"${extra}}`;
  test(`Codex completes the UUID-less ${what} acknowledged by seatd before resetting`, async () => {
    await onSession(
      launchArgsOn(CODEX),
      async (scene) => {
        const { daemon, first, seen, host } = scene;
        const { codex, started, complete, resume } = backendOn(scene);
        try {
          await until(() => inputOf(first).includes(BRIEF), "launcher wrote brief");
          codex.feed();
          await until(
            () => started.length === 1 && seen().some((frame) => frame.includes('"isReplay":true')),
            "Codex is running brief",
          );
          daemon.offer({ ok: true, result: { id: "61", line } });
          await until(
            () => daemon.sent("pipeInput").some((ack) => ack.written === "61"),
            "seatd acknowledged write",
          );
          codex.feed();
          await until(
            () => codex.saved.some((entry) => entry.includes("enqueue") && entry.includes(TASK)),
            "Codex queued the UUID-less line",
          );
          await clearIsWaiting(scene);
          codex.feed();
          complete("turn-1");
          expect(await afterFirstResult(scene)).toBe(true);
          resume.resolve();
          await until(() => started.length === SECOND, "queued work reached backend");
          complete("turn-2");
          await until(
            () => seen().some((frame) => frame.includes('"type":"conversation_reset"')),
            "Desktop reset",
          );
          expect(resultsBeforeReset(seen())).toHaveLength(SECOND);
          expect(started.filter((input) => input.includes(TASK))).toHaveLength(1);
          expect(inputOf(host.started[1])).not.toContain(TASK);
        } finally {
          resume.resolve();
          await codex.stop();
        }
      },
      { firstLines: [BRIEF], hasSeatdLines: true },
    );
  });
}

test("a backend-open error without a user echo settles A alone; Codex gives B its own outcome before reset", async () => {
  await onSession(launchArgsOn(CODEX), async (scene) => {
    const { first, seen, host } = scene;
    const a = Promise.withResolvers<void>();
    const b = Promise.withResolvers<void>();
    let opens = 0;
    const codex = attachCodex(scene, {
      start: async () => {
        opens += 1;
        if (opens === SECOND) {
          await a.promise;
        }
        if (opens === THIRD) {
          await b.promise;
        }
        return { connection: undefined, reason: `backend unavailable on open ${opens}` };
      },
    });
    try {
      await until(() => inputOf(first).includes(INITIALIZE), "launcher wrote initialize");
      codex.feed();
      await until(() => opens === 1, "initialize attempted backend open");
      host.send(`${typed("task A", "", "user-A")}\n${typed("task B", "", "user-B")}\n`);
      await clearIsWaiting(scene);
      codex.feed();
      await until(() => opens === SECOND, "A started opening the backend");
      a.resolve();
      await until(() => opens === THIRD || host.started.length > 1, "B's backend attempt or premature reset");
      expect(await afterFirstResult(scene)).toBe(true);
      b.resolve();
      await until(
        () => seen().some((line) => line.includes('"type":"conversation_reset"')),
        "clear completed",
      );
      const results = resultsBeforeReset(seen());
      expect(results).toHaveLength(SECOND);
      expect(results.every((line) => line.includes('"is_error":true'))).toBe(true);
      expect(results[0]).toContain("backend unavailable on open 2");
      expect(results[1]).toContain("backend unavailable on open 3");
      expect(seen().some((line) => line.includes('"isReplay":true'))).toBe(false);
    } finally {
      a.resolve();
      b.resolve();
      await codex.stop();
    }
  });
});
