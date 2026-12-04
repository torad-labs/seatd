import { expect, test } from "bun:test";
import { createFakeAgy, createLineStream, createSessionHarness, ROSTER_RESULT } from "../acp/_acp-fake.ts";
import type { AcpSessionMapping, JsonRecord } from "../acp/acp.types.ts";
import type { PeerEnv, PeerInboxOptions } from "../acp/acp-peer.types.ts";
import { createPeerDeliveries } from "../acp/acp-peer-inbox.service.ts";
import { runAcpSession } from "../acp/acp-session.service.ts";
import { GEMINI, INITIALIZE, inputOf, launchArgsOn, OLD_ID, onSession, typed } from "./_pipe-clear-scene.ts";
import { beforeReset, control, feedThrough, type Scene } from "./_pipe-drain-scene.ts";
import { childInput } from "./_pipe-live-codex.ts";
import { until } from "./_pipe-scene.ts";

function backend(
  opening: PromiseWithResolvers<void>,
  allowOpen: PromiseWithResolvers<void>,
): {
  readonly edge: ReturnType<typeof createFakeAgy>;
  readonly calls: readonly string[];
} {
  const calls: string[] = [];
  const edge = createFakeAgy(async (method, params) => {
    if (method === "session/new") {
      opening.resolve();
      await allowOpen.promise;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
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
  readonly inbox: PromiseWithResolvers<PeerInboxOptions>;
  readonly calls: readonly string[];
  feed(): void;
  stop(): Promise<void>;
}

function gatedMap(
  h: ReturnType<typeof createSessionHarness>,
  saved: Promise<void>,
): NonNullable<typeof h.deps.sessionMap> {
  const map = h.deps.sessionMap;
  if (map === undefined) {
    throw new Error("Missing session map edge");
  }
  return {
    ...map,
    write: async (id: string, mapping: AcpSessionMapping): Promise<void> => {
      if (h.emitted.some((frame) => frame.type === "result")) {
        await saved;
      }
      await map.write(id, mapping);
    },
  };
}

function geminiOn(scene: Scene): Gemini {
  const opening = Promise.withResolvers<void>();
  const allowOpen = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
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
        });
      },
      writeLine: (frame: JsonRecord): void => {
        h.emitted.push(frame);
        if (!closed) {
          scene.first?.say(JSON.stringify(frame));
        }
      },
      sessionMap: gatedMap(h, saved.promise),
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
    inbox,
    calls,
    ...childInput(scene, stdin),
    stop: async (): Promise<void> => {
      end();
      saved.resolve();
      allowOpen.resolve();
      await session;
      scene.host.started.at(-1)?.end({ code: 0, signal: undefined });
      await scene.running;
    },
  };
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
      const receipt = createPeerDeliveries().accept(peer, (delivery) => inbox.enqueue(peer, delivery));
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
