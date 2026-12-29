import { expect, test } from "bun:test";
import { createLineStream, createSessionHarness } from "../acp/_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT } from "../acp/_acp-fake-connection.ts";
import type { AcpSessionMapping, JsonRecord } from "../acp/acp.types.ts";
import type { PeerEnv, PeerInboxOptions, PeerOutcome } from "../acp/acp-peer.types.ts";
import { createPeerDeliveries } from "../acp/acp-peer-inbox.service.ts";
import { runAcpSession } from "../acp/acp-session.service.ts";
import { GEMINI, inputOf, launchArgsOn, OLD_ID, onSession, SET_FABLE, typed } from "./_pipe-clear-scene.ts";
import { beforeReset, control, feedThrough, type Scene } from "./_pipe-drain-scene.ts";
import { childInput } from "./_pipe-live-codex.ts";
import { until } from "./_pipe-scene.ts";
import { acceptSwitch } from "./_pipe-switch-scene.ts";
import { INITIALIZE } from "./_pipe-turn-scene.ts";

function backend(
  opening: PromiseWithResolvers<void>,
  allowOpen: PromiseWithResolvers<void>,
): {
  readonly edge: ReturnType<typeof createFakeAgy>;
  readonly calls: readonly string[];
} {
  const calls: string[] = [];
  const edge = createFakeAgy(async (method, params) => {
    if (method === "open") {
      opening.resolve();
      await allowOpen.promise;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      calls.push(JSON.stringify(params.prompt));
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  return { edge, calls };
}

interface Gemini {
  readonly opening: PromiseWithResolvers<void>;
  readonly allowOpen: PromiseWithResolvers<void>;
  readonly saved: PromiseWithResolvers<void>;
  readonly savedA: PromiseWithResolvers<void>;
  readonly inbox: PromiseWithResolvers<PeerInboxOptions>;
  readonly calls: readonly string[];
  feed(): void;
  stop(): Promise<void>;
}

function gatedMap(
  h: ReturnType<typeof createSessionHarness>,
  saves: readonly Promise<void>[],
): NonNullable<typeof h.deps.sessionMap> {
  const map = h.deps.sessionMap;
  if (map === undefined) {
    throw new Error("Missing session map edge");
  }
  return {
    ...map,
    write: async (id: string, mapping: AcpSessionMapping): Promise<void> => {
      await saves[h.emitted.filter((frame) => frame.type === "result").length - 1];
      await map.write(id, mapping);
    },
  };
}

function geminiOn(scene: Scene): Gemini {
  const opening = Promise.withResolvers<void>();
  const allowOpen = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  const savedA = Promise.withResolvers<void>();
  const stdin = createLineStream();
  const stop = Promise.withResolvers<void>();
  const inbox = Promise.withResolvers<PeerInboxOptions>();
  const { edge, calls } = backend(opening, allowOpen);
  const h = createSessionHarness({ argv: [`--session-id=${OLD_ID}`, `--model=${GEMINI}`], agy: edge });
  let closed = false;
  const session = runAcpSession(
    {
      ...h.deps,
      openPeerInbox: (_env: PeerEnv, options: PeerInboxOptions) => {
        inbox.resolve(options);
        return Promise.resolve({
          socketPath: "/fixture",
          beginShutdown: () => undefined,
          close: () => Promise.resolve(),
          closeSync: () => undefined,
        });
      },
      writeLine: (frame: JsonRecord): void => {
        h.emitted.push(frame);
        if (!closed) {
          scene.first?.say(JSON.stringify(frame));
        }
      },
      sessionMap: gatedMap(h, [saved.promise, savedA.promise]),
    },
    stdin.iterable,
    { shutdown: stop.promise },
  );
  const end = (): void => {
    closed = true;
    stop.resolve();
    stdin.end();
  };
  scene.host.onSignal((child, signal) => {
    if (child === scene.first) {
      end();
    }
    child.end({ code: undefined, signal });
  });
  return {
    opening,
    allowOpen,
    saved,
    savedA,
    inbox,
    calls,
    ...childInput(scene.first, stdin),
    stop: async (): Promise<void> => {
      end();
      saved.resolve();
      savedA.resolve();
      allowOpen.resolve();
      await session;
      scene.host.started.at(-1)?.end({ code: 0, signal: undefined });
      await scene.running;
    },
  };
}

async function peerAheadOfBoth(
  scene: Scene,
  gemini: Gemini,
  replacement: string,
): Promise<PeerOutcome["status"]> {
  const inbox = await gemini.inbox.promise;
  await feedThrough(scene, gemini, INITIALIZE);
  await gemini.opening.promise;
  const peer = { kind: "message", id: "peer-id", text: "native task", name: "peer" } as const;
  const receipt = createPeerDeliveries().accept((delivery) => inbox.enqueue(peer, delivery));
  const mark = control("both-admitted", "get_binary_version");
  const users = ["A", "M"].map((uuid) => typed(uuid, '"priority":"later",', uuid));
  scene.host.send([...users, replacement, mark, ""].join("\n"));
  await feedThrough(scene, gemini, mark);
  await until(
    () => scene.seen().some((line) => line.includes('"request_id":"both-admitted"')),
    "old translator parsed both users",
  );
  gemini.allowOpen.resolve();
  const { status } = await receipt;
  await until(() => scene.seen().some((line) => line.includes('"type":"result"')), "peer finished");
  return status;
}

async function finishBothBeforeSelection(scene: Scene, gemini: Gemini): Promise<void> {
  gemini.saved.resolve();
  await until(
    () => scene.seen().filter((line) => line.includes('"type":"result"')).length === 2,
    "A finished",
  );
  const mark = control("M-still-admitted", "get_binary_version");
  scene.host.send(`${mark}\n`);
  await feedThrough(scene, gemini, mark);
  await until(
    () => scene.seen().some((line) => line.includes('"request_id":"M-still-admitted"')),
    "old program still responsive",
  );
  gemini.savedA.resolve();
  await until(() => inputOf(scene.host.started[1]).includes(SET_FABLE), "model changed");
  await acceptSwitch(scene.host.started[1], "r-fable");
}

test("a translated selection waits for both human tasks behind a native peer", async () => {
  await onSession(launchArgsOn(GEMINI), async (scene) => {
    const gemini = geminiOn(scene);
    try {
      expect(await peerAheadOfBoth(scene, gemini, SET_FABLE)).toBe("delivered");
      await finishBothBeforeSelection(scene, gemini);
      expect(gemini.calls).toEqual(["native task", "A", "M"].map((body) => expect.stringContaining(body)));
    } finally {
      await gemini.stop();
    }
  });
});

for (const { ending, replacement, owed } of [
  { ending: "exit", replacement: "", owed: ["A", "M"] },
  { ending: "clear then exit", replacement: typed("/clear", "", "clear"), owed: ["A", "M", "clear"] },
]) {
  test(`two personal messages admitted behind a native peer retain their own results: ${ending}`, async () => {
    await onSession(launchArgsOn(GEMINI), async (scene) => {
      const gemini = geminiOn(scene);
      try {
        expect(await peerAheadOfBoth(scene, gemini, replacement)).toBe("delivered");
        scene.first?.end({ code: 1, signal: undefined });
        expect(await scene.running).toBe(1);
        expect(scene.host.started).toHaveLength(1);
        expect(gemini.calls).toEqual([expect.stringContaining("native task")]);
        const results = scene.seen().filter((line) => line.includes('"type":"result"'));
        expect(results).toEqual([
          expect.stringContaining('"is_error":false'),
          ...owed.map((id) => expect.stringContaining(`"user_message_uuid":"${id}"`)),
        ]);
        expect(results.slice(1).every((line) => line.includes('"is_error":true'))).toBe(true);
      } finally {
        await gemini.stop();
      }
    });
  });
}

test("a native Gemini peer finishes during open; its receipt, replay and result do not release a personal message's clear", async () => {
  await onSession(launchArgsOn(GEMINI), async (scene) => {
    const gemini = geminiOn(scene);
    try {
      const inbox = await gemini.inbox.promise;
      await feedThrough(scene, gemini, INITIALIZE);
      await gemini.opening.promise;
      const peer = {
        kind: "message",
        id: "fixture-peer-id",
        text: "native inbox task",
        name: "fixture peer",
      } as const;
      const receipt = createPeerDeliveries().accept((delivery) => inbox.enqueue(peer, delivery));
      const mark = control("after-clear", "get_context_usage");
      scene.host.send(
        [typed("personal task", '"priority":"later",', "person"), typed("/clear"), mark, ""].join("\n"),
      );
      await feedThrough(scene, gemini, mark);
      gemini.allowOpen.resolve();
      expect((await receipt).status).toBe("delivered");
      await until(
        () => scene.seen().some((line) => line.includes('"type":"result"')),
        "peer finished while saving is held",
      );
      const stillHere = control("after-peer", "get_context_usage");
      scene.host.send(`${stillHere}\n`);
      await until(
        () => scene.host.started.length > 1 || inputOf(scene.first).includes(stillHere),
        "observed child after peer result",
      );
      expect(inputOf(scene.first)).toContain(stillHere);
      gemini.saved.resolve();
      gemini.savedA.resolve();
      const before = await beforeReset(scene);
      expect(gemini.calls).toEqual([
        expect.stringContaining(peer.text),
        expect.stringContaining("personal task"),
      ]);
      expect(before.filter((line) => line.includes('"isReplay":true'))).toEqual([
        expect.stringContaining('"peer"'),
        expect.stringContaining('"uuid":"person"'),
      ]);
      expect(before.filter((line) => line.includes('"type":"result"'))).toEqual([
        expect.stringContaining('"is_error":false'),
        expect.stringContaining('"is_error":false'),
      ]);
    } finally {
      await gemini.stop();
    }
  });
});
