import { expect, test } from "bun:test";
import { readPipeAction } from "@seatd/protocol/pipe-actions";
import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { TRANSLATOR_PEER_PATH } from "./_stdio-translator-peer.adapter.ts";
import { executableTranslator } from "./executable-translator.adapter.ts";
import { openTranslator } from "./pipe-translator.service.ts";
import { parseWireLine } from "./translator-wire.policy.ts";

const EVENT_TIME = 10;

const CATALOG: AdapterCatalog = {
  adapter: "peer-target",
  revision: "1",
  interfaces: ["conversation@1"],
  facts: { turnEnded: { type: "object" } },
  actions: { input: { type: "object", required: ["text"] } },
  evidenceKinds: ["protocol"],
};

test("executableTranslator speaks the stdio translator contract across open, client, stream, replace, and close", async () => {
  const translator = await executableTranslator({ argv: [process.execPath, TRANSLATOR_PEER_PATH] });
  const opened = await openTranslator(translator, {
    source: "pipe:exec",
    sessionId: "sess-exec",
    actor: "client",
    generation: 1,
    catalog: CATALOG,
  });
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  const { session } = opened;
  try {
    const fromClient = await session.onClient(JSON.stringify({ say: "hello peer" }));
    const [action] = fromClient.actions;
    expect(action).toBeDefined();
    if (action === undefined) {
      throw new Error("expected peer action");
    }
    expect(action.name).toBe("input");
    expect(action.payload).toEqual({ text: "hello peer" });
    expect(readPipeAction(action.pipeAction).ok).toBe(true);

    const fromStream = await session.onStream({
      kind: "fact",
      child: 1,
      seq: 1,
      at: EVENT_TIME,
      fact: {
        id: "f1",
        generation: 1,
        revision: "1",
        parents: [],
        evidence: "protocol",
        name: "turnEnded",
        payload: {
          turn: "1:t1",
          opener: null,
          contributors: [],
          unconfirmed: [],
          status: "succeeded",
          reply: "peer reply",
        },
      },
    });
    const [firstFrame] = fromStream.frames;
    expect(parseWireLine(firstFrame ?? "")).toEqual({
      peer: "reply",
      sessionId: "sess-exec",
      reply: "peer reply",
    });
    await session.replace(2, CATALOG);
  } finally {
    await session.close();
  }
});

test("executableTranslator rejects an executable that emits malformed requirements", async () => {
  await expect(
    executableTranslator({ argv: [process.execPath, TRANSLATOR_PEER_PATH, "bad-requirements"] }),
  ).rejects.toThrow("expected translator requirements first");
});
