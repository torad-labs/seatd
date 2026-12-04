import { expect, test } from "bun:test";
import { createFakeAgy } from "../acp/_acp-fake.ts";
import { BRIEF, CODEX, inputOf, launchArgsOn, onSession, typed } from "./_pipe-clear-scene.ts";
import { beforeReset, control, feedThrough, type Scene } from "./_pipe-drain-scene.ts";
import { attachCodex } from "./_pipe-live-codex.ts";
import { until } from "./_pipe-scene.ts";

const BODY = 160_000;
const SPLIT = 85_000;
const TASK = "queued personal message";

function backend(called: string[]): ReturnType<typeof createFakeAgy> {
  return createFakeAgy((method, params) => {
    if (method.startsWith("thread/")) {
      return { kind: "result", result: { thread: { id: "fixture" } } };
    }
    if (method === "turn/start") {
      called.push(JSON.stringify(params.input));
      return { kind: "result", result: { turn: { id: `turn-${called.length}` } } };
    }
    return { kind: "result", result: {} };
  });
}

function complete(edge: ReturnType<typeof backend>, id: string): void {
  edge.emit({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id, status: "completed" } } });
}

async function submit(scene: Scene, isStock: boolean): Promise<void> {
  if (isStock) {
    const line = `{"type":"user","message":{"role":"user","content":"${TASK}"},"parent_tool_use_id":null,"priority":"next"}`;
    scene.daemon.offer({ ok: true, result: { id: "11", line } });
    await until(
      () => scene.daemon.sent("pipeInput").some((v) => v.written === "11"),
      "seatd received the write acknowledgement",
    );
  } else {
    const line = `{"type":"user","message":{"role":"user","content":"${TASK}${".".repeat(BODY)}"},"priority":"next","uuid":"late-uuid"}`;
    scene.host.send(line.slice(0, SPLIT));
    await until(
      () => inputOf(scene.first).includes(TASK),
      "the head streamed before the UUID existed on the pipe",
    );
    scene.host.send(`${line.slice(SPLIT)}\n`);
    await until(() => inputOf(scene.first).includes("late-uuid"), "the tail reached the translator");
  }
}

for (const route of ["stock anonymous", "streamed late UUID"]) {
  test(`Codex withdraws a ${route} admission by its actual queue UUID; only the brief finishes before reset`, async () => {
    await onSession(
      launchArgsOn(CODEX),
      async (scene) => {
        const called: string[] = [];
        const edge = backend(called);
        const codex = attachCodex(scene, {
          start: () => Promise.resolve({ connection: edge.connection, reason: "" }),
        });
        try {
          await feedThrough(scene, codex, BRIEF);
          await until(() => called.length === 1, "brief running");
          await submit(scene, route === "stock anonymous");
          codex.feed();
          const enqueued = (): string | undefined =>
            codex.saved.find((line) => line.includes("enqueue") && line.includes(TASK));
          await until(() => enqueued() !== undefined, "Codex recorded its admission");
          const target: string = JSON.parse(enqueued() ?? "{}").commandUuid;
          const cancel = control(
            "withdraw",
            "cancel_async_message",
            Object.fromEntries([["message_uuid", target]]),
          );
          scene.host.send(`${typed("/clear")}\n${cancel}\n`);
          await feedThrough(scene, codex, cancel);
          await until(
            () => scene.seen().some((line) => line.includes('"cancelled":true')),
            "withdrawn by Codex",
          );
          complete(edge, "turn-1");
          const before = await beforeReset(scene);
          expect(called).toHaveLength(1);
          expect(before.filter((line) => line.includes('"request_id":"withdraw"'))).toEqual([
            expect.stringContaining('"cancelled":true'),
          ]);
          expect(before.filter((line) => line.includes('"type":"result"'))).toEqual([
            expect.stringContaining('"is_error":false'),
          ]);
        } finally {
          await codex.stop();
        }
      },
      { hasSeatdLines: true, firstLines: [BRIEF] },
    );
  });
}

function reorderingBackend(scene: Scene): {
  readonly gate: PromiseWithResolvers<void>;
  readonly called: readonly string[];
  readonly first: ReturnType<typeof backend>;
  readonly next: ReturnType<typeof backend>;
  readonly codex: ReturnType<typeof attachCodex>;
  readonly reopening: Promise<void>;
} {
  const gate = Promise.withResolvers<void>();
  const called: string[] = [];
  const first = backend(called);
  const next = backend(called);
  let opens = 0;
  const reopening = Promise.withResolvers<void>();
  const codex = attachCodex(scene, {
    start: async () => {
      opens += 1;
      if (opens === 1) {
        return { connection: first.connection, reason: "" };
      }
      if (opens === 2) {
        return { connection: undefined, reason: "newest task open failed" };
      }
      reopening.resolve();
      await gate.promise;
      return { connection: next.connection, reason: "" };
    },
  });
  return { gate, called, first, next, codex, reopening: reopening.promise };
}

async function reorderThenClear(scene: Scene, codex: ReturnType<typeof attachCodex>): Promise<void> {
  const mark = control("through-clear", "get_context_usage");
  const tasks = [
    typed("oldest", '"priority":"next",', "q-a"),
    typed("surviving task", '"priority":"now",', "q-c"),
    typed("newest", '"priority":"now",', "q-b"),
  ];
  scene.host.send([...tasks, typed("/clear"), mark, ""].join("\n"));
  await feedThrough(scene, codex, mark);
  await until(
    () => scene.seen().some((line) => line.includes('"request_id":"through-clear"')),
    "all three admitted",
  );
}

test("Send Now changes which Codex action fails on open; withdrawing the oldest leaves only the surviving prompt", async () => {
  await onSession(
    launchArgsOn(CODEX),
    async (scene) => {
      const { gate, called, first, next, codex, reopening } = reorderingBackend(scene);
      try {
        await feedThrough(scene, codex, BRIEF);
        await until(() => called.length === 1, "brief running");
        await reorderThenClear(scene, codex);
        first.closeIncoming();
        await reopening;
        const cancel = control(
          "withdraw-oldest",
          "cancel_async_message",
          Object.fromEntries([["message_uuid", "q-a"]]),
        );
        scene.host.send(`${cancel}\n`);
        await feedThrough(scene, codex, cancel);
        await until(() => scene.seen().some((line) => line.includes('"cancelled":true')), "oldest withdrawn");
        gate.resolve();
        await until(() => called.length === 2, "surviving task running");
        complete(next, "turn-2");
        const before = await beforeReset(scene);
        expect(called).toEqual([
          expect.stringContaining("Run the brief"),
          expect.stringContaining("surviving task"),
        ]);
        expect(before.filter((line) => line.includes('"isReplay":true'))).toEqual([
          expect.stringContaining("brief-1"),
          expect.stringContaining("q-c"),
        ]);
        const results = before.filter((line) => line.includes('"type":"result"'));
        expect(results).toEqual([
          expect.stringContaining('"is_error":true'),
          expect.stringContaining("newest task open failed"),
          expect.stringContaining('"is_error":false'),
        ]);
        expect(results[1]).toContain('"user_message_uuid":"q-b"');
      } finally {
        gate.resolve();
        await codex.stop();
      }
    },
    { firstLines: [BRIEF] },
  );
});
