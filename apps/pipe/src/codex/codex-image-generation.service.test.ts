import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { notifyFrom, openCodexWorld, resultsOf, userLine } from "./_codex-events-world.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";

/*
 * An image Codex generates is shown by the file Codex saved it to. The step carries the image itself inline, about a
 * megabyte of base64 (`result`), and none of it reaches Desktop: a card that held it would put a megabyte into the
 * conversation for every image. Codex's app-server is the fake at the edge; the step's fields are codex-cli 0.170.0's
 * `ImageGenerationItem`.
 */

const THREAD = "thread-1";
const TURN = "turn-1";
const SAVED_PATH = "/workspace/project/.codex/images/lighthouse.png";
const MEGABYTE = 1_048_576;
/** The generated image as Codex carries it inline: a megabyte of base64. */
const INLINE_IMAGE = "iVBORw0KGgo".padEnd(MEGABYTE, "A");

function fakeCodex(): FakeRpc {
  return createFakeCodex((method) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: THREAD } } };
    }
    if (method === "turn/start") {
      return { kind: "result", result: { turn: { id: TURN, status: "inProgress" } } };
    }
    return { kind: "result", result: {} };
  });
}

function step(server: FakeRpc, method: "item/started" | "item/completed", entry: JsonRecord): void {
  notifyFrom(server, method, { threadId: THREAD, turnId: TURN, item: entry });
}

test("a generated image is shown by the path Codex saved it to, and none of its inline bytes reach Desktop", async () => {
  const server = fakeCodex();
  const world = await openCodexWorld([server]);
  world.stdin.push(userLine("u-1", "Draw a lighthouse"));
  await waitUntil(() => server.calls.some((call) => call.method === "turn/start"), "the turn started");

  const image = {
    type: "imageGeneration",
    id: "image-1",
    revisedPrompt: "A lighthouse at dusk",
    failure: null,
    generationId: null,
  };
  step(server, "item/started", { ...image, status: "inProgress", result: "" });
  step(server, "item/completed", {
    ...image,
    status: "completed",
    savedPath: SAVED_PATH,
    result: INLINE_IMAGE,
  });
  notifyFrom(server, "turn/completed", { threadId: THREAD, turn: { id: TURN, status: "completed" } });
  await waitUntil(() => resultsOf(world).length === 1, "the turn's result");
  world.stdin.end();
  await world.running;

  const shown = JSON.stringify(world.emitted);
  expect(shown).toContain("codex_imageGeneration");
  expect(shown).toContain(SAVED_PATH);
  expect(shown).not.toContain("iVBORw0KGgo");
  expect(shown.length).toBeLessThan(INLINE_IMAGE.length);
});
